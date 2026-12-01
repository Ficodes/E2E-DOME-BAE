import {
  api, assetTypes, assertNoHook, CatalogRecord, checkout, createPluginSpec, HookEvent,
  installFixture, launchSpec, publishProduct, retireCatalogRecords, TestPlugin,
  trackCatalogRecords, usePersonalSession, waitForHook
} from '../../support/plugins'
import { BILLING_SERVER_URL, CHARGING_URL, TMF_URL } from '../../support/endpoints'
import { assertInventoryProductStatus, openInventoryProduct, openProductInventory } from '../../support/inventory'
import { completeOrganizationProfiles } from '../../support/organization'

interface PaymentRecord {
  customerBillId: string; paymentType: string; paymentReference: string
  retryCount: number; firstFailedAt: string | null
  contract: { item_id: string; product_id: string }
}
interface RecoverySettings { graceHours: number; providerRole: string; buyerRole: string }
const billing = `${TMF_URL}/tmf-api/customerBillManagement/v4`

function runPayments() {
  return cy.request('POST', `${CHARGING_URL}/charging/api/test/paymentScheduler`, {}).its('status').should('eq', 200)
}

function rates(productId: string): Cypress.Chainable<any[]> {
  return cy.request({ url: `${billing}/appliedCustomerBillingRate`, qs: { 'product.id': productId, limit: 100 } })
    .then(({ body }) => body)
}

function bill(id: string, state: string) {
  return cy.request(`${billing}/customerBill/${encodeURIComponent(id)}`).then(({ body }) => {
    expect(body.state, `bill ${id}`).to.eq(state)
    return body
  })
}

// Match calendar-month billing, including a start on the 29th, 30th or 31st.
function nextMonth(value: string): string {
  const date = new Date(value)
  const day = date.getUTCDate()
  date.setUTCDate(1)
  date.setUTCMonth(date.getUTCMonth() + 1)
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
  date.setUTCDate(Math.min(day, lastDay))
  return date.toISOString()
}

function nextBill(productId: string, previous: any): Cypress.Chainable<any> {
  const boundary = previous.periodCoverage.endDateTime
  let knownIds: string[]
  rates(productId).then(before => { knownIds = before.map(rate => rate.id).sort() })
  // Just before expiry must not produce a bill. No browser/server clock changes.
  cy.request('POST', `${CHARGING_URL}/charging/api/test/billingScheduler`, {
    date: new Date(new Date(boundary).getTime() - 1).toISOString()
  })
  rates(productId).then(before => expect(before.map(rate => rate.id).sort()).to.deep.eq(knownIds))
  cy.request('POST', `${CHARGING_URL}/charging/api/test/billingScheduler`, { date: boundary })
  return rates(productId).then(after => {
    const added = after.filter(rate => !knownIds.includes(rate.id))
    expect(added, 'one new monthly applied rate').to.have.length(1)
    const rate = added[0]
    expect(rate.product.id).to.eq(productId)
    expect(rate.type).to.eq('recurring-prepaid')
    expect(new Date(rate.periodCoverage.startDateTime).toISOString()).to.eq(new Date(boundary).toISOString())
    expect(new Date(rate.periodCoverage.endDateTime).toISOString()).to.eq(nextMonth(boundary))
    expect(rate.taxIncludedAmount).to.deep.eq(previous.taxIncludedAmount)
    expect(rate.bill.id).not.to.eq(previous.bill.id)
    return bill(rate.bill.id, 'new').then(() => rate)
  })
}

describe('Plugin recurring payment recovery', () => {
  let records: CatalogRecord[]
  beforeEach(() => {
    records = []
    // An explicit failure is preferable to silently losing this scenario in DPAS.
    expect(Cypress.env('PAYMENT_METHOD'), 'run with E2E_SUITE=plugins').to.eq('stripe')
    trackCatalogRecords(records)
  })
  afterEach(() => {
    cy.task('plugins:fail', null)
    retireCatalogRecords(records)
  })

  it('renews successfully, retries a failed payment, then terminates after recovery expires', () => {
    let service: TestPlugin
    let resource: TestPlugin
    let name: string
    let product: any
    let order: any
    let successfulRate: any
    let failedRate: any
    let unpaid: any
    let failed: PaymentRecord
    let retried: PaymentRecord
    let expired: PaymentRecord
    let settings: RecoverySettings
    const instances: Record<string, any> = {}
    const specifications: Record<string, any> = {}
    const paymentScope = () => ({ customerBillId: failedRate.bill.id, productId: product.id })

    function assertLifecycle(event: HookEvent, plugin: TestPlugin, contract?: PaymentRecord['contract']) {
      const [provider, buyer, instance, purchase, rawOrder, actualContract] = event.args
      const party = (role: string) => product.relatedParty.find((item: any) => item.role.toLowerCase() === role.toLowerCase()).id
      expect(event.rejected).to.eq(false)
      expect(provider.actor_id).to.eq(party(settings.providerRole))
      expect(buyer.actor_id).to.eq(party(settings.buyerRole))
      expect(provider.actor_id).not.to.eq(buyer.actor_id)
      expect(instance.id).to.eq(instances[plugin.type].id)
      expect(instance[`${plugin.type}Characteristic`]).to.deep.eq(instances[plugin.type][`${plugin.type}Characteristic`])
      expect(purchase.id).to.eq(product.id)
      expect(purchase.productOffering.id).to.eq(product.productOffering.id)
      expect(rawOrder.id).to.eq(order.id)
      const item = order.productOrderItem.find((item: any) => item.productOffering.id === product.productOffering.id)
      expect(actualContract).to.include({ item_id: String(item.id), product_id: product.id })
      if (contract) expect(actualContract).to.include(contract)
    }

    function expectOnlySuccessfulRenewal() {
      for (const plugin of [service, resource]) {
        waitForHook(plugin, `on_${plugin.type}_renewal`, `${name} ${plugin.type}`).then(events => {
          expect(events).to.have.length(1)
          expect(events[0].kwargs).to.deep.eq({ customer_bill_id: successfulRate.bill.id })
          assertLifecycle(events[0], plugin)
        })
      }
    }

    cy.task<RecoverySettings>('payments:prepare').then(value => {
      settings = value
      expect(settings.graceHours).to.be.greaterThan(0)
    })
    cy.clearBilling()
    cy.loginAsAdmin()
    completeOrganizationProfiles()
    usePersonalSession()
    api('GET', assetTypes).its('status').should('eq', 200)
    cy.changeSessionTo('SELLER ORG')
    installFixture('service', false, 'recurring-recovery').then(plugin => { service = plugin })
    installFixture('resource', true, 'recurring-recovery').then(plugin => { resource = plugin })
    cy.then(() => {
      name = `recovery ${service.id.split('-').slice(-2).join('-')}`
      for (const plugin of [service, resource]) {
        createPluginSpec(plugin, `${name} ${plugin.type}`).then(saved => { specifications[plugin.type] = saved })
      }
      for (const plugin of [service, resource]) {
        launchSpec(plugin, `${name} ${plugin.type}`)
      }
      publishProduct(name, `${name} service`, `${name} resource`, 'automatic', true)
      for (const plugin of [service, resource]) {
        for (const entity of ['product_spec', 'product_offering']) {
          for (const operation of ['creation', 'update']) {
            for (const phase of ['pre', 'post']) {
              const entityName = `${name} ${entity === 'product_spec' ? 'product' : 'offering'}`
              waitForHook(plugin, `on_${phase}_${entity}_${operation}`, entityName).then(events => {
                expect(events).to.have.length(1)
                const [, spec, productSpec, offering] = events[0].args
                expect(spec.id).to.eq(specifications[plugin.type].id)
                expect(productSpec.name).to.eq(`${name} product`)
                if (offering) expect(offering.name).to.eq(`${name} offering`)
                expect(events[0].rejected).to.eq(false)
              })
            }
          }
        }
      }
      checkout(name, 'automatic', true)
      cy.get<string>('@pluginOrderId').then(id => api('GET', `/ordering/productOrder/${encodeURIComponent(id)}`))
        .then(({ body }) => { order = body; expect(order.state).to.eq('completed') })
      openProductInventory('active')
      assertInventoryProductStatus(`${name} offering`, 'active')
      openInventoryProduct(`${name} offering`).then(id => api('GET', `/inventory/product/${encodeURIComponent(id)}`))
        .then(({ body }) => {
          product = body
          expect(product.status).to.eq('active')
          expect(product.realizingService).to.have.length(1)
          expect(product.realizingResource).to.have.length(1)
          for (const plugin of [service, resource]) {
            const reference = product[plugin.type === 'service' ? 'realizingService' : 'realizingResource'][0]
            api('GET', `/${plugin.type}Inventory/${plugin.type}/${encodeURIComponent(reference.id)}`).then(({ body: instance }) => {
              instances[plugin.type] = instance
              const values = Object.fromEntries(instance[`${plugin.type}Characteristic`].map((c: any) => [c.name.toLowerCase(), c.value]))
              expect(values).to.include({ [`${plugin.type} type`]: plugin.categoryId, region: 'eu' })
              expect(String(values.enabled).toLowerCase()).to.eq('false')
            })
            waitForHook(plugin, `on_${plugin.type}_activation`, `${name} ${plugin.type}`).then(events => {
              expect(events).to.have.length(1)
              assertLifecycle(events[0], plugin)
            })
            assertNoHook(plugin, `on_${plugin.type}_renewal`, `${name} ${plugin.type}`)
          }
        })
      // Purchase pays the initial prepaid month. Generate and pay the next month.
      cy.then(() => rates(product.id)).then(initial => {
        expect(initial).to.have.length(1)
        bill(initial[0].bill.id, 'settled')
        return nextBill(product.id, initial[0])
      }).then(rate => { successfulRate = rate })
      runPayments()
      cy.then(() => bill(successfulRate.bill.id, 'settled'))
      cy.then(expectOnlySuccessfulRenewal)
      cy.then(() => api('GET', `/inventory/product/${encodeURIComponent(product.id)}`)).its('body.status').should('eq', 'active')
      cy.then(() => nextBill(product.id, successfulRate)).then(rate => { failedRate = rate })
      cy.then(() => bill(failedRate.bill.id, 'new')).then(value => { unpaid = value })
      cy.request(`${BILLING_SERVER_URL}/stripe/set-recurring-status/requires_payment_method`)
      runPayments()
      cy.then(() => cy.task<PaymentRecord>('payments:record', paymentScope())).then(record => {
        failed = record
        expect(record.paymentType).to.eq('stripe')
        expect(record.retryCount).to.eq(1)
        expect(record.firstFailedAt).to.be.a('string')
        cy.request(`${BILLING_SERVER_URL}/v1/payment_intents/${record.paymentReference}`)
          .its('body.status').should('eq', 'requires_payment_method')
      })
      cy.then(() => bill(failedRate.bill.id, 'new'))
      cy.then(() => api('GET', `/inventory/product/${encodeURIComponent(product.id)}`)).its('body.status').should('eq', 'active')

      // Retry while inside the grace period; failure must not restart its clock.
      cy.request(`${BILLING_SERVER_URL}/stripe/set-recurring-status/requires_payment_method`)
      runPayments()
      cy.then(() => cy.task<PaymentRecord>('payments:record', paymentScope())).then(record => {
        retried = record
        expect(record.retryCount).to.eq(failed.retryCount + 1)
        expect(record.paymentReference).not.to.eq(failed.paymentReference)
        expect(record.firstFailedAt).to.eq(failed.firstFailedAt)
        cy.request(`${BILLING_SERVER_URL}/v1/payment_intents/${record.paymentReference}`)
          .its('body.status').should('eq', 'requires_payment_method')
      })
      cy.then(() => bill(failedRate.bill.id, 'new'))
      cy.then(() => api('GET', `/inventory/product/${encodeURIComponent(product.id)}`)).its('body.status').should('eq', 'active')
      cy.then(() => {
        expectOnlySuccessfulRenewal()
        for (const plugin of [service, resource]) assertNoHook(plugin, `on_${plugin.type}_termination`, `${name} ${plugin.type}`)
      })

      // Only this failed bill is aged; production code performs every state transition.
      cy.then(() => cy.task<PaymentRecord>('payments:expireRecovery', paymentScope())).then(record => {
        expired = record
        expect(record.retryCount).to.eq(retried.retryCount)
        expect(record.paymentReference).to.eq(retried.paymentReference)
        expect(new Date(record.firstFailedAt + 'Z').getTime()).to.be.lessThan(Date.now() - settings.graceHours * 3600000)
      })
      runPayments()
      cy.then(() => api('GET', `/inventory/product/${encodeURIComponent(product.id)}`)).then(({ body }) => {
        expect(body.status).to.eq('terminated')
        expect(Number.isFinite(Date.parse(body.terminationDate))).to.eq(true)
      })
      cy.then(() => bill(failedRate.bill.id, 'onHold')).then(closed => {
        expect(closed.taxIncludedAmount).to.deep.eq(unpaid.taxIncludedAmount)
        expect(closed.taxExcludedAmount).to.deep.eq(unpaid.taxExcludedAmount)
        expect(closed.appliedPayment).to.deep.eq(unpaid.appliedPayment)
      })
      cy.then(() => rates(product.id)).then(all => {
        expect(all).to.have.length(3)
        expect(all.find(rate => rate.id === failedRate.id)).to.deep.eq(failedRate)
      })
      cy.then(() => {
        expectOnlySuccessfulRenewal()
        for (const plugin of [service, resource]) {
          waitForHook(plugin, `on_${plugin.type}_termination`, `${name} ${plugin.type}`).then(events => {
            expect(events).to.have.length(1)
            assertLifecycle(events[0], plugin, expired.contract)
            expect(events[0].kwargs).to.deep.eq({})
          })
          api('GET', `/${plugin.type}Inventory/${plugin.type}/${encodeURIComponent(instances[plugin.type].id)}`)
            .its(plugin.type === 'service' ? 'body.state' : 'body.resourceStatus')
            .should('eq', plugin.type === 'service' ? 'terminated' : 'suspended')
        }
        cy.task('plugins:pending', product.id).should('eq', 0)
      })

      runPayments()
      cy.then(() => cy.task<PaymentRecord>('payments:record', paymentScope())).then(record => {
        expect(record).to.deep.eq(expired)
      })
      cy.then(() => bill(failedRate.bill.id, 'onHold'))
      cy.then(() => {
        expectOnlySuccessfulRenewal()
        for (const plugin of [service, resource]) {
          waitForHook(plugin, `on_${plugin.type}_termination`, `${name} ${plugin.type}`).should('have.length', 1)
        }
      })
      openProductInventory('terminated')
      assertInventoryProductStatus(`${name} offering`, 'terminated')
    })
  })
})
