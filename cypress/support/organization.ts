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

// Same completeness rules as the frontend's incomplete-organization notice.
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
  cy.getBySel('organizationNoticeProfile').should('be.visible').click()
  cy.location('pathname').should('eq', '/profile')
  if (!hasCountry(profile)) cy.getBySel('orgCountry').select(ORGANIZATION_COUNTRY)
  if (!hasEmail(profile)) {
    cy.get('org-info #contactTitle').type('Email')
    cy.get('org-info input[formControlName="email"]').filter(':visible').type(ORGANIZATION_EMAILS[name])
    cy.getBySel('saveOrgProfile').click()
  }
  cy.getBySel('orgUpdate').click()
  cy.wait('@updateOrganization').its('response.statusCode').should('be.oneOf', [200, 204])
}

/**
 * Give both test organizations the country and email required for marketplace
 * operations. Call it right after cy.loginAsAdmin(): the frontend starts in the
 * user's first organization, and while that organization is incomplete its
 * notice covers the account menu used to change sessions.
 *
 * Each incomplete organization is updated from the profile linked in its
 * notice. Complete profiles are left untouched. The active session is unspecified;
 * callers select the session they need afterwards.
 */
export function completeOrganizationProfiles() {
  cy.intercept('PATCH', '**/party/organization/*').as('updateOrganization')
  cy.window({ log: false }).then(win => {
    const session = JSON.parse(win.localStorage.getItem('login_items') || '{}')
    const names = Object.keys(ORGANIZATION_EMAILS) as OrganizationName[]
    const current = names.find(name =>
      session.organizations?.some((item: any) => item.name === name && item.id === session.logged_as))
    if (current) {
      organizationProfile(current).then(profile => {
        if (!hasCountry(profile) || !hasEmail(profile)) {
          completeThroughProfile(current, profile)
        } else {
          // A payment-only reminder can also cover the session switcher.
          cy.get('app-organization-profile-notice').should('have.attr', 'aria-busy', 'false')
          cy.get('app-organization-profile-notice').then(notice => {
            if (notice.find('[data-cy="closeOrganizationProfileNotice"]').length) {
              cy.getBySel('closeOrganizationProfileNotice').click()
            }
          })
        }
      })
    }
    for (const name of names.filter(name => name !== current)) {
      organizationProfile(name).then(profile => {
        if (!hasCountry(profile) || !hasEmail(profile)) completeThroughProfile(name, profile)
      })
    }
  })
}

/** Standard VAT percentage of the organizations' country, as served by the VAT mock. */
export const VAT_RATE: number = (vatRates as Record<string, number>)[ORGANIZATION_COUNTRY]

/** Tax-included amount as charging computes it: rounded half up to cents. */
export function withVat(amount: number, ratePercent = VAT_RATE): number {
  return Math.round((amount * (100 + ratePercent) / 100 + Number.EPSILON) * 100) / 100
}
