import { openAccountPage, openMarketplace, openSearch } from './navigation'
import { api } from './api'
import { HAPPY_JOURNEY } from './happy-journey-constants'
import {
  addToCartAndWait,
  createOffering,
  updateOffering,
  clickLoadMoreUntilGone,
  clickLoadMoreUntilFound,
  createRequestTracker,
  waitForInitialPaginatedList,
  waitForPaginatedTab,
} from './form-helpers'

export const unchecked= 'unchecked'
export const ack = 'acknowledged'
export const inProgress = 'inProgress'
export const completed = 'completed'
export const cancelled = 'cancelled'
export const failed = 'failed'

/** Wait for the order page's own loading state rather than its detail requests. */
export function waitForOrderList(action: () => void = () => {}): void {
  action()
  cy.get('app-order-info').should($orders => {
    // Check both in the same retried assertion. Do not require observing the
    // spinner appear: a fast load may finish before Cypress samples the DOM.
    expect($orders.children('[role="status"]').filter(':visible'), 'order list loading spinner')
      .to.have.length(0)
    expect($orders.find('[data-cy="ordersTable"]'), 'loaded orders table').to.be.visible
  })
}

export function confirmOrderAction(): void {
  cy.getBySel('confirmActionBtn').click()
  cy.wait('@patchOrder').then(({ response }) => {
    expect(response?.statusCode).to.eq(200)
    const order = response!.body
    const completed = order.productOrderItem
      .filter((item: any) => item.state === 'completed')
      .map((item: any) => item.productOffering.id)

    // The seller confirms the order, but Inventory requires the buyer's organization ID from checkout.
    const url = `/inventory/product?name=oid-${encodeURIComponent(order.id)}&status=active`
    return cy.get('@createOrder').its('request.headers.x-organization')
      .should('be.a', 'string').and('not.be.empty')
      .then(buyerOrgId => api('GET', url, undefined, true, buyerOrgId))
      .then(({ body }) => {
        expect(body.map((product: any) => product.productOffering.id), 'active offerings for this order')
          .to.have.members(completed)
      })
  })
  cy.wait('@patchOrder').its('response.statusCode').should('eq', 200)
  cy.getBySel('confirmActionBtn').should('not.be.visible')
}

interface GlobalStateSetupParams {
  catalogName: string
  productSpecName: string
  offeringAutoName: string
  offeringSemiName: string
  offeringManualName: string
}

/**
 * Setup function for the 'before' hook in global states tests
 * Creates the necessary offerings and prepares the environment
 */
export function setupGlobalStateBefore(params: GlobalStateSetupParams) {
  const { catalogName, productSpecName, offeringAutoName, offeringSemiName, offeringManualName } = params

  cy.clearBilling()
  cy.loginAsAdmin()
  cy.changeSessionTo('SELLER ORG')
  cy.on('uncaught:exception', (err) => {
    // Log all errors to help debug
    console.error('Uncaught exception:', err.message)
    // Ignore cross-origin errors from proxy.docker
    if (err.message.includes("Unexpected token '<'")) {
      return false
    }
  })
  // Verify that catalog and product spec exist (from happy journey test)
  openAccountPage('offerings')
  // The default Draft view may already be loaded and can be empty. Select the
  // Published tab before requiring the table containing the shared catalogue.
  cy.getBySel('catalogSection').click()
  waitForPaginatedTab('**/catalog/catalog?*lifecycleStatus=Launched*', () => {
    cy.contains('button', 'Published').click()
  })
  cy.getBySel('catalogTable').should('be.visible')
  clickLoadMoreUntilGone(10, '[data-cy="catalogRow"]')
  cy.getBySel('catalogTable').contains(catalogName).should('be.visible')

  waitForInitialPaginatedList('**/catalog/productSpecification?*', () => {
    cy.getBySel('prdSpecSection').click()
  })
  waitForPaginatedTab('**/catalog/productSpecification?*lifecycleStatus=Launched*', () => {
    cy.contains('button', 'Validated').click()
  })
  cy.getBySel('prodSpecTable').should('be.visible')
  clickLoadMoreUntilGone(10, '[data-cy="prodSpecRow"]')
  cy.getBySel('prodSpecTable').contains(productSpecName).should('be.visible')

  createOffering({
        name: offeringAutoName,
        description: HAPPY_JOURNEY.offering.description,
        productSpecName: productSpecName,
        catalogName: catalogName,
        detailedDescription: HAPPY_JOURNEY.offering.detailedDescription,
        mode: "paid",
        pricePlan: {name: HAPPY_JOURNEY.pricePlan.name, description: "descr"},
        priceComponent: {name: HAPPY_JOURNEY.priceComponent.name, description: "descr", price: HAPPY_JOURNEY.priceComponent.price, type: HAPPY_JOURNEY.priceComponent.type},
        procurement: "automatic"
      })


  updateOffering({ name: offeringAutoName, status: 'launched' })

  createOffering({
        name: offeringManualName,
        description: HAPPY_JOURNEY.offering.description,
        productSpecName: productSpecName,
        catalogName: catalogName,
        detailedDescription: HAPPY_JOURNEY.offering.detailedDescription,
        mode: "paid",
        pricePlan: {name: HAPPY_JOURNEY.pricePlan.name, description: "descr"},
        priceComponent: {name: HAPPY_JOURNEY.priceComponent.name, description: "descr", price: HAPPY_JOURNEY.priceComponent.price, type: HAPPY_JOURNEY.priceComponent.type},
        procurement: "manual"
      })

  updateOffering({ name: offeringManualName, status: 'launched' })

  createOffering({
        name: offeringSemiName,
        description: HAPPY_JOURNEY.offering.description,
        productSpecName: productSpecName,
        catalogName: catalogName,
        detailedDescription: HAPPY_JOURNEY.offering.detailedDescription,
        mode: "paid",
        pricePlan: {name: HAPPY_JOURNEY.pricePlan.name, description: "descr"},
        priceComponent: {name: HAPPY_JOURNEY.priceComponent.name, description: "descr", price: HAPPY_JOURNEY.priceComponent.price, type: HAPPY_JOURNEY.priceComponent.type},
        procurement: "payment-automatic"
      })

  updateOffering({ name: offeringSemiName, status: 'launched' })
}

/**
 * Setup function for the 'beforeEach' hook in global states tests
 * Prepares the order with all three offerings in the expected initial state
 */
export function setupGlobalStateBeforeEach(params: GlobalStateSetupParams & { autoName: string, semiName: string, manualName: string }, nTest: number = 1) {
  const { catalogName, offeringAutoName, offeringSemiName, offeringManualName, autoName, semiName, manualName} = params

  cy.clearBilling()
  cy.intercept('POST', '**/billing/order/').as('postOrder')
  cy.intercept('POST', '**/shoppingCart/item/').as('postCart')
  cy.intercept('POST', '**/ordering/productOrder').as('createOrder')
  // Checkout needs the account list, not every order's account-detail request.
  cy.intercept({ method: 'GET', pathname: /\/account\/billingAccount\/?$/ }).as('getBilling')
  cy.intercept('GET', '**/catalog/productOffering?*', (request) => {
    delete request.headers['if-none-match']
  })
  cy.intercept('PATCH', '**/ordering/productOrder/**').as('patchOrder')

  cy.loginAsAdmin()
  cy.on('uncaught:exception', (err) => {
    // Log all errors to help debug
    console.error('Uncaught exception:', err.message)
    // Ignore cross-origin errors from proxy.docker
    if (err.message.includes("Unexpected token '<'")) {
      return false
    }
  })

  openMarketplace()
  cy.changeSessionTo('BUYER ORG')
  api('POST', '/shoppingCart/empty/', {}).its('status').should('eq', 204)
  cy.intercept('GET', '**/shoppingCart/item/').as('cartItem')

  const openOfferingDrawer = (offeringName: string) => {
    openSearch()
    clickLoadMoreUntilFound(offeringName, '[data-cy="baeCard"]')
    cy.openAddToCartDrawerFromSearch(offeringName)
  }

  // AUTO
  openOfferingDrawer(offeringAutoName)
  // Select the drawer that contains the auto offering name
  cy.contains('[data-cy="toCartDrawer"]', `Adding ${offeringAutoName} to cart`).within(() => {
    cy.contains(HAPPY_JOURNEY.pricePlan.name).click()
    cy.getBySel('acceptTermsCheckbox').click()
    addToCartAndWait()
  })
  cy.wait('@postOrder')
  cy.wait('@postCart')

  //SEMI
  openOfferingDrawer(offeringSemiName)
  // Select the drawer that contains the semi-proc offering name
  cy.contains('[data-cy="toCartDrawer"]', `Adding ${offeringSemiName} to cart`).within(() => {
    cy.contains(HAPPY_JOURNEY.pricePlan.name).click()
    cy.getBySel('acceptTermsCheckbox').click()
    addToCartAndWait()
  })
  cy.wait('@postOrder')
  cy.wait('@postCart')

  //MANUAL
  // Catalogue-detail intercepts here would remain active on the orders page.
  const cartReadyTracker = createRequestTracker('**/shoppingCart/item/', 500)
  openOfferingDrawer(offeringManualName)
  // Select the drawer that contains the manual offering name
  cartReadyTracker.waitForAction(() => {
    cy.contains('[data-cy="toCartDrawer"]', `Adding ${offeringManualName} to cart`).within(() => {
      cy.contains(HAPPY_JOURNEY.pricePlan.name).click()
      cy.getBySel('acceptTermsCheckbox').click()
      addToCartAndWait()
    })
  })
  cy.wait('@postOrder')
  cy.wait('@postCart')

  cy.getBySel('shoppingCart').click()
  for (const name of [offeringAutoName, offeringSemiName, offeringManualName]) {
    cy.get('#cart-drawer').contains(name).should('be.visible')
  }
  cy.getBySel('cartPurchase').should('be.visible').should('not.be.disabled').click()

  cy.deferPaymentRedirect()

  cy.wait('@getBilling')
  cy.getBySel('checkout').should('be.visible').should('not.be.disabled').click()
  cy.wait('@createOrder').then(({ response }) => {
    expect(response?.statusCode).to.eq(201)
    expect(response!.body.productOrderItem).to.have.length(3)
  })
  waitForOrderList()

  waitForOrderList(() => cy.changeSessionTo('SELLER ORG'))
  // Navigate to product orders as provider after the organization reload settles.
  openAccountPage('orders')
  waitForOrderList(() => cy.getBySel('asProviderTab').should('be.visible').click())

  // Find the most recent order (first row) and acknowledge it
  cy.getBySel('ordersTable').find('tbody tr').first().within(() => {
    cy.contains(/inprogress/i)
    cy.getBySel('viewOrderDetails').click()
  })
  cy.getBySel('globalState').contains(/inprogress/i)
  cy.getBySel('orderItems').contains('tr', autoName).contains(/inprogress/i)
  cy.getBySel('orderItems').contains('tr', semiName).contains(/inprogress/i)
  switch (nTest){
    case 1:
    case 2:
    case 3:
    case 4:
    case 6:
      cy.getBySel('orderItems').contains('tr', manualName).contains( /unchecked/i)
      if (nTest === 1) break

      cy.getBySel('orderItems').contains('tr', manualName).within(() => {
        cy.getBySel('acknowledgeOrder').click()
      })
      confirmOrderAction()
      // Find the most recent order (first row) and acknowledge it
      cy.getBySel('ordersTable').find('tbody tr').first().within(() => {
        cy.contains(/inprogress/i)
        cy.getBySel('viewOrderDetails').click()
      })
      if (nTest === 6) break

      cy.getBySel('orderItems').contains('tr', manualName).within(() => {
        cy.getBySel('startOrderTreatment').click()
      })
      confirmOrderAction()
      cy.getBySel('ordersTable').find('tbody tr').first().within(() => {
        cy.contains(/inprogress/i)
        cy.getBySel('viewOrderDetails').click()
      })
      if (nTest === 2) break
      let orderAction = 'completeOrder'
      if (nTest === 3){
        orderAction = 'failOrder'
      }
      cy.getBySel('orderItems').contains('tr', manualName).within(() => {
        cy.getBySel(orderAction).click()
      })
      confirmOrderAction()
      cy.getBySel('ordersTable').find('tbody tr').first().within(() => {
        cy.contains(/inprogress/i)
        cy.getBySel('viewOrderDetails').click()
      })
      break
    case 5:
      cy.getBySel('orderItems').contains('tr', manualName).contains( /unchecked/i)
      cy.getBySel('orderItems').contains('tr', manualName).within(() => {
        cy.getBySel('rejectOrder').click()
      })
      confirmOrderAction()
      cy.getBySel('ordersTable').find('tbody tr').first().within(() => {
        cy.contains(/inprogress/i)
        cy.getBySel('viewOrderDetails').click()
      })
    default:
      break
  }
}
