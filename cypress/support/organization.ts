import vatRates from '../../EUVAT-server/vat-rates.json'
import { api } from './api'

/**
 * Country of both test organizations. Charging applies VAT only when the buyer
 * and seller organizations have the same country, using the buyer country's
 * standard rate from the VAT service (the EUVAT-server mock in E2E stacks).
 */
export const ORGANIZATION_COUNTRY = 'ES'

const ORGANIZATION_EMAILS = { 'SELLER ORG': 'seller@test.com', 'BUYER ORG': 'buyer@test.com' } as const
type OrganizationName = keyof typeof ORGANIZATION_EMAILS

interface OrganizationProfile {
  partyCharacteristic?: { name?: string; value?: unknown }[]
  contactMedium?: { mediumType?: string }[]
}

// An organization needs a country and an email for marketplace operations.
const hasCountry = (profile: OrganizationProfile) =>
  (profile.partyCharacteristic ?? []).some(item => item.name === 'country' && item.value !== undefined && item.value !== null)
const hasEmail = (profile: OrganizationProfile) =>
  (profile.contactMedium ?? []).some(medium => medium.mediumType?.toLowerCase() === 'email')

function organizationProfile(name: OrganizationName): Cypress.Chainable<OrganizationProfile> {
  return cy.window({ log: false }).then(win => {
    const session = JSON.parse(win.localStorage.getItem('login_items') || '{}')
    const organization = session.organizations?.find((item: any) => item.name === name)
    expect(organization?.partyId, `${name} party`).to.be.a('string').and.not.be.empty
    return api('GET', `/party/organization/${encodeURIComponent(organization.partyId)}`, undefined, true, organization.id)
      .its('body')
  })
}

function completeThroughProfile(name: OrganizationName, profile: OrganizationProfile) {
  cy.changeSessionTo(name)
  cy.getBySel('userDropdown').then($menu => {
    if (!$menu.is(':visible')) cy.getBySel('loggedAcc').filter(':visible').click()
  })
  cy.getBySel('userProfile').should('be.visible').click()
  // Acting for an organization, the profile opens on the company section.
  cy.location('pathname').should('eq', '/profile')
  if (!hasCountry(profile)) cy.getBySel('orgCountry').select(ORGANIZATION_COUNTRY)
  if (!hasEmail(profile)) {
    cy.getBySel('addContact').click()
    cy.getBySel('contactCategory').should('be.visible').type('Email')
    cy.getBySel('contactTypeEmail').check()
    cy.getBySel('contactEmail').should('be.visible').type(ORGANIZATION_EMAILS[name])
    cy.getBySel('saveOrgProfile').should('be.enabled').click()
  }
  cy.getBySel('orgUpdate').click()
  cy.wait('@updateOrganization').its('response.statusCode').should('be.oneOf', [200, 204])
}

/**
 * Give both test organizations the country and email required for marketplace
 * operations. Call it right after cy.loginAsAdmin().
 *
 * Each incomplete organization is updated from its company profile, opened
 * through the account menu. Complete profiles are left untouched. The active
 * session is unspecified; callers select the session they need afterwards.
 */
export function completeOrganizationProfiles() {
  cy.intercept('PATCH', '**/party/organization/*').as('updateOrganization')
  for (const name of Object.keys(ORGANIZATION_EMAILS) as OrganizationName[]) {
    organizationProfile(name).then(profile => {
      if (!hasCountry(profile) || !hasEmail(profile)) completeThroughProfile(name, profile)
    })
  }
}

/** Standard VAT percentage of the organizations' country, as served by the VAT mock. */
export const VAT_RATE: number = (vatRates as Record<string, number>)[ORGANIZATION_COUNTRY]

/** Tax-included amount as charging computes it: rounded half up to cents. */
export function withVat(amount: number, ratePercent = VAT_RATE): number {
  return Math.round((amount * (100 + ratePercent) / 100 + Number.EPSILON) * 100) / 100
}
