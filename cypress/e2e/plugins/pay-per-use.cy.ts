import {
  api, assetTypes, CatalogRecord, checkout, createPluginSpec, HookEvent, installFixture,
  launchSpec, publishProduct, retireCatalogRecords, TestPlugin, trackCatalogRecords,
  usePersonalSession, waitForHook
} from '../../support/plugins'
import { createUsageSpec } from '../../support/form-helpers'
import { assertInventoryProductStatus, openInventoryProduct, openProductInventory } from '../../support/inventory'
import { CHARGING_URL, TMF_URL } from '../../support/endpoints'
import { completeOrganizationProfiles, withVat } from '../../support/organization'

interface AccountingRecord { date: string; unit: string; value: string }
const usageApi = `${TMF_URL}/tmf-api/usageManagement/v4`
const billingApi = `${TMF_URL}/tmf-api/customerBillManagement/v4`
const metrics = { service: 'api_calls', resource: 'storage_gb' }
const prices = { service: 0.2, resource: 0.5 }

// Calendar months, including starts on the 29th, 30th or 31st.
function nextMonth(value: string): string {
  const result = new Date(value)
  const day = result.getUTCDate()
  result.setUTCDate(1)
  result.setUTCMonth(result.getUTCMonth() + 1)
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate()
  result.setUTCDate(Math.min(day, lastDay))
  // Preserve sub-millisecond precision used by charging's period comparison.
  return result.toISOString().replace(/\.\d{3}Z$/, value.match(/\.\d+Z$/)?.[0] || '.000Z')
}

describe('Plugin pay-per-use accounting and billing', () => {
  let records: CatalogRecord[]
  let plugins: TestPlugin[]
  let name: string
  let specification: any
  let product: any
  let order: any
  let firstEnd: string
  let secondEnd: string
  let settings: { providerRole: string; buyerRole: string }
  let instances: Record<string, any>
  let components: Record<string, any>
  let expectedUsage: AccountingRecord[]

  function usages(): Cypress.Chainable<any[]> {
    return cy.request({ url: `${usageApi}/usage`, qs: { 'usageSpecification.id': specification.id, limit: 100 } })
      .then(({ body }) => {
        // Also check the returned association; another purchase must never contribute.
        for (const usage of body) expect(usage.ratedProductUsage.some((entry: any) => entry.productRef?.id === product.id)).to.eq(true)
        return body
      })
  }

  function rates(): Cypress.Chainable<any[]> {
    return cy.request({ url: `${billingApi}/appliedCustomerBillingRate`, qs: { 'product.id': product.id, limit: 100 } })
      .then(({ body }) => body)
  }

  // The billing scheduler is global, so other active purchases on the same
  // billing account may also be billed. Identify bills through this product's
  // rates and require every bill to contain only this product's charges.
  function verifyProductBills(all: any[], expectedBills: number) {
    for (const rate of all) {
      expect(rate.isBilled, `rate ${rate.id} isBilled`).to.eq(true)
      expect(rate.bill?.id, `rate ${rate.id} bill`).to.be.a('string').and.not.be.empty
    }
    const billIds = [...new Set(all.map(rate => rate.bill.id as string))]
    expect(billIds).to.have.length(expectedBills)
    for (const billId of billIds) {
      cy.request({ url: `${billingApi}/appliedCustomerBillingRate`, qs: { 'bill.id': billId, limit: 100 } }).then(({ body }) => {
        expect(body, `rates in bill ${billId}`).to.have.length(2)
        for (const rate of body) expect(rate.product.id).to.eq(product.id)
      })
    }
  }

  function runBilling(date: string) {
    return cy.request('POST', `${CHARGING_URL}/charging/api/test/billingScheduler`, { date })
      .its('status').should('eq', 200)
  }

  function queue(service: { date: string; value: string }[], resource: { date: string; value: string }[]) {
    for (const plugin of plugins) {
      const batch = (plugin.type === 'service' ? service : resource).map(record => ({ ...record, unit: metrics[plugin.type] }))
      expectedUsage.push(...batch)
      cy.task('accounting:queue', { pluginId: plugin.id, instanceId: instances[plugin.type].id, records: batch })
    }
  }

  function verifyUsage(periodEnd?: string) {
    usages().then(documents => {
      expect(documents).to.have.length(expectedUsage.length)
      const actual = documents.map(document => {
        expect(document.usageSpecification.id).to.eq(specification.id)
        expect(document.usageType).to.eq('event')
        expect(document.usageCharacteristic).to.have.length(1)
        for (const role of [settings.providerRole, settings.buyerRole]) {
          const source = product.relatedParty.find((party: any) => party.role.toLowerCase() === role.toLowerCase())
          const parties = document.relatedParty.filter((party: any) => party.role.toLowerCase() === role.toLowerCase())
          expect(parties).to.have.length(1)
          expect(parties[0]).to.include({ id: source.id, '@referredType': 'Organization' })
        }
        const billed = periodEnd && Date.parse(document.usageDate) < Date.parse(periodEnd)
        expect(document.status).to.eq(billed ? 'billed' : 'received')
        const metric = document.usageCharacteristic[0]
        return { date: new Date(document.usageDate).toISOString(), unit: metric.name, value: String(metric.value) }
      })
      expect(actual).to.have.deep.members(expectedUsage.map(record => ({ ...record, date: new Date(record.date).toISOString() })))
    })
  }

  function verifyAccountingCalls(count: number, batchSizes: number[]) {
    for (const plugin of plugins) {
      const entityName = `${name} ${plugin.type}`
      waitForHook(plugin, 'on_usage_refresh', entityName).then(events => {
        expect(events).to.have.length(count)
        for (const event of events) {
          const [provider, buyer, instance, purchase, localOrder, contract] = event.args
          expect(event.rejected).to.eq(false)
          expect(instance.id).to.eq(instances[plugin.type].id)
          expect(purchase.id).to.eq(product.id)
          expect(localOrder.order_id).to.eq(order.id)
          expect(contract).to.include({ product_id: product.id, item_id: order.productOrderItem[0].id })
          for (const [actor, role] of [[provider, settings.providerRole], [buyer, settings.buyerRole]]) {
            expect(actor.actor_id).to.eq(product.relatedParty.find((party: any) => party.role.toLowerCase() === role.toLowerCase()).id)
          }
        }
      })
      waitForHook(plugin, 'get_pending_accounting', entityName).then(events => {
        expect(events).to.have.length(count)
        expect(events.map(event => event.result.length)).to.deep.eq(batchSizes)
        for (const event of events) {
          expect(event.args[0].id).to.eq(instances[plugin.type].id)
          expect(event.args[1].product_id).to.eq(product.id)
          expect(event.args[2].order_id).to.eq(order.id)
          for (const record of event.result) expect(record.unit).to.eq(metrics[plugin.type])
        }
      })
    }
  }

  function verifyBill(start: string, end: string, quantities: { service: number; resource: number }, totalRates: number) {
    return rates().then(all => {
      expect(all).to.have.length(totalRates)
      verifyProductBills(all, totalRates / 2)
      const cycle = all.filter(rate => Date.parse(rate.periodCoverage.startDateTime) === Date.parse(start))
      expect(cycle).to.have.length(2)
      const billIds = [...new Set(cycle.map(rate => rate.bill.id))]
      expect(billIds).to.have.length(1)
      let dutyFree = 0
      let included = 0
      for (const plugin of plugins) {
        const rate = cycle.find(rate => {
          const characteristic = rate.characteristic
          return (Array.isArray(characteristic) ? characteristic : [characteristic])
            .some((entry: any) => entry.name === 'popid' && entry.value === components[plugin.type].id)
        })
        expect(rate, `applied rate for ${plugin.type}`).to.exist
        expect(rate.product.id).to.eq(product.id)
        expect(rate.type).to.eq('usage')
        expect(Date.parse(rate.periodCoverage.endDateTime)).to.eq(Date.parse(end))
        const amount = quantities[plugin.type] * prices[plugin.type]
        const withTax = withVat(amount)
        expect(Number(rate.taxExcludedAmount.value)).to.be.closeTo(amount, 0.000001)
        expect(Number(rate.taxIncludedAmount.value)).to.eq(withTax)
        expect(rate.taxIncludedAmount.unit).to.eq('EUR')
        dutyFree += amount
        included += withTax
      }
      return cy.request(`${billingApi}/customerBill/${encodeURIComponent(billIds[0])}`).then(({ body }) => {
        expect(body.state).to.eq('new')
        expect(body.billingAccount.id).to.eq(product.billingAccount.id)
        expect(Number(body.taxExcludedAmount.value)).to.be.closeTo(dutyFree, 0.000001)
        expect(Number(body.taxIncludedAmount.value)).to.be.closeTo(included, 0.000001)
        return body.id as string
      })
    })
  }

  beforeEach(() => {
    records = []
    plugins = []
    instances = {}
    components = {}
    expectedUsage = []
    product = undefined
    expect(Cypress.env('PAYMENT_METHOD')).to.eq('stripe')
    trackCatalogRecords(records)
    cy.task<typeof settings>('payments:prepare').then(value => { settings = value })
    cy.clearBilling()
    cy.loginAsAdmin()
    completeOrganizationProfiles()
    usePersonalSession()
    api('GET', assetTypes).its('status').should('eq', 200)
    cy.changeSessionTo('SELLER ORG')
    const purpose = `usage-${Date.now()}`
    installFixture('service', false, purpose, [metrics.service]).then(plugin => { plugins.push(plugin) })
    installFixture('resource', false, purpose, [metrics.resource]).then(plugin => { plugins.push(plugin) })
    cy.then(() => {
      name = `${purpose} ${plugins[0].id.split('-').slice(-2).join('-')}`
      cy.intercept('POST', '**/usageSpecification').as('createUsageSpec')
      createUsageSpec({ name: `${name} metrics`, description: 'Provider accounting metrics',
        metrics: Object.values(metrics).map(metric => ({ name: metric, description: metric })) })
      cy.wait('@createUsageSpec').then(({ response }) => {
        expect(response?.statusCode).to.eq(201)
        specification = response!.body
        expect(specification.specCharacteristic.map((metric: any) => metric.name)).to.have.members(Object.values(metrics))
        api('PATCH', `/usage/usageSpecification/${encodeURIComponent(specification.id)}`, { lifecycleStatus: 'Launched' })
      })
      for (const plugin of plugins) createPluginSpec(plugin, `${name} ${plugin.type}`)
      for (const plugin of plugins) launchSpec(plugin, `${name} ${plugin.type}`)
      publishProduct(name, `${name} service`, `${name} resource`, 'automatic', false,
        plugins.map(plugin => ({ name: metrics[plugin.type], description: 'Metered usage', price: prices[plugin.type], type: 'usage',
          usageInput: [`${name} metrics`, metrics[plugin.type]] })))
      checkout(name, 'automatic', true, false, true)
      cy.get<string>('@pluginOrderId').then(id => api('GET', `/ordering/productOrder/${encodeURIComponent(id)}`))
        .then(({ body }) => { order = body; expect(order.state).to.eq('completed') })
      openProductInventory('active')
      assertInventoryProductStatus(`${name} offering`, 'active')
      openInventoryProduct(`${name} offering`).then(id => api('GET', `/inventory/product/${encodeURIComponent(id)}`)).then(({ body }) => {
        product = body
        expect(product.status).to.eq('active')
        firstEnd = nextMonth(product.startDate)
        secondEnd = nextMonth(firstEnd)
        for (const plugin of plugins) {
          const references = product[plugin.type === 'service' ? 'realizingService' : 'realizingResource']
          expect(references).to.have.length(1)
          api('GET', `/${plugin.type}Inventory/${plugin.type}/${encodeURIComponent(references[0].id)}`).then(({ body: instance }) => {
            instances[plugin.type] = instance
            expect(instance[`${plugin.type}Characteristic`].find((entry: any) => entry.name.trim().toLowerCase() === `${plugin.type} type`).value).to.eq(plugin.categoryId)
          })
          waitForHook(plugin, `on_${plugin.type}_activation`, `${name} ${plugin.type}`).then(events => {
            expect(events).to.have.length(1)
            expect(events[0].args[3].id).to.eq(product.id)
          })
        }
        for (const reference of product.productPrice) {
          api('GET', `/catalog/productOfferingPrice/${encodeURIComponent(reference.productOfferingPrice.id)}`).then(({ body: component }) => {
            if (component.priceType !== 'usage') return
            const domain = component.unitOfMeasure.units === metrics.service ? 'service' : 'resource'
            expect(component.usageSpecId).to.eq(specification.id)
            expect(Number(component.price.value)).to.eq(prices[domain])
            components[domain] = component
          })
        }
      })
      cy.then(() => rates()).should('have.length', 0)
      cy.then(() => usages()).should('have.length', 0)
      cy.then(() => expect(Object.keys(components)).to.have.members(['service', 'resource']))
    })
  })

  afterEach(() => {
    cy.task('plugins:fail', null)
    // Global billing cron scans all active products. Retire this purchase even
    // after an assertion failure so the next case cannot charge its usage.
    cy.then(() => {
      if (product?.id) cy.task('accounting:cleanupPurchase', product.id, { timeout: 120000 })
    })
    retireCatalogRecords(records)
  })

  it('collects accounting, refreshes during billing and prices two monthly usage periods', () => {
    let firstBill: string
    const day = (offset: number) => new Date(Date.parse(product.startDate) + offset * 86400000).toISOString()
    cy.then(() => queue([{ date: day(1), value: '10' }], [{ date: day(1), value: '2' }]))
    cy.task('accounting:run', null, { timeout: 120000 })
    cy.then(() => { verifyUsage(); verifyAccountingCalls(1, [1]) })
    cy.then(() => queue([{ date: day(2), value: '15' }], [{ date: day(2), value: '3' }]))
    cy.task('accounting:run', null, { timeout: 120000 })
    cy.task('accounting:run', null, { timeout: 120000 })
    cy.then(() => { verifyUsage(); verifyAccountingCalls(3, [1, 1, 0]) })
    cy.then(() => queue([{ date: day(3), value: '5' }, { date: firstEnd, value: '7' }],
      [{ date: day(3), value: '1' }, { date: firstEnd, value: '4' }]))
    cy.then(() => runBilling(new Date(Date.parse(firstEnd) - 1000).toISOString()))
    cy.then(() => rates()).should('have.length', 0)
    cy.then(() => verifyAccountingCalls(3, [1, 1, 0]))
    cy.then(() => runBilling(firstEnd))
    cy.then(() => verifyBill(product.startDate, firstEnd, { service: 30, resource: 6 }, 2)).then(id => { firstBill = id })
    cy.then(() => { verifyUsage(firstEnd); verifyAccountingCalls(4, [1, 1, 0, 2]) })
    cy.then(() => runBilling(firstEnd))
    cy.then(() => verifyBill(product.startDate, firstEnd, { service: 30, resource: 6 }, 2)).then(id => expect(id).to.eq(firstBill))
    cy.then(() => verifyAccountingCalls(4, [1, 1, 0, 2]))
    cy.then(() => runBilling(secondEnd))
    cy.then(() => verifyBill(firstEnd, secondEnd, { service: 7, resource: 4 }, 4)).then(id => expect(id).not.to.eq(firstBill))
    cy.then(() => { verifyUsage(secondEnd); verifyAccountingCalls(5, [1, 1, 0, 2, 0]) })
    cy.then(() => api('GET', `/inventory/product/${encodeURIComponent(product.id)}`)).its('body.status').should('eq', 'active')
  })

  it('does not bill incomplete accounting after a plugin failure, then recovers the pending batch', () => {
    cy.then(() => {
      const date = new Date(Date.parse(product.startDate) + 86400000).toISOString()
      queue([{ date, value: '10' }], [{ date, value: '2' }])
      cy.task('plugins:fail', { pluginId: plugins[0].id, hook: 'get_pending_accounting', entityName: `${name} service` })
    })
    cy.then(() => runBilling(firstEnd))
    cy.then(() => rates()).should('have.length', 0)
    cy.then(() => usages()).should('have.length', 0)
    cy.then(() => waitForHook(plugins[0], 'get_pending_accounting', `${name} service`)).then(events => {
      expect(events).to.have.length(1)
      expect(events[0].rejected).to.eq(true)
      expect(events[0].result).to.have.length(1)
    })
    cy.task('plugins:fail', null)
    cy.then(() => runBilling(firstEnd))
    cy.then(() => verifyBill(product.startDate, firstEnd, { service: 10, resource: 2 }, 2))
    cy.then(() => verifyUsage(firstEnd))
  })
})
