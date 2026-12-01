import { defineConfig } from 'cypress'
import { pluginTasks } from './cypress/plugins/tasks'

const suite = process.env.E2E_SUITE || 'all'
if (!['all', 'dpas', 'redsys', 'plugins', 'core'].includes(suite)) throw new Error(`Unknown E2E_SUITE: ${suite}`)
// Keep core as a compatibility alias for existing local commands.
const nonPluginSuite = ['dpas', 'redsys', 'core'].includes(suite)
const stripeOnlySpecs = [
  'cypress/e2e/plugins/recurring-payment-recovery.cy.ts',
  'cypress/e2e/plugins/pay-per-use.cy.ts'
]
const paymentMethod = suite === 'plugins' ? 'stripe'
  : ['dpas', 'redsys'].includes(suite) ? suite : process.env.BAE_CB_PAYMENT_METHOD || 'dpas'
const excludedSpecs = nonPluginSuite ? ['cypress/e2e/plugins/**/*.cy.ts']
  : paymentMethod !== 'stripe' ? stripeOnlySpecs : []
const specPattern = suite === 'plugins' ? 'cypress/e2e/plugins/**/*.cy.ts'
  : suite === 'redsys' ? 'cypress/e2e/{01-happy-journey,04-billing-and-payment-scheduler}.cy.ts'
  : 'cypress/e2e/**/*.cy.ts'

export default defineConfig({
  e2e: {
    viewportWidth: 1920,
    viewportHeight: 1080,
    baseUrl: 'http://localhost:4200',
    supportFile: 'cypress/support/e2e.ts',
    specPattern,
    excludeSpecPattern: excludedSpecs,
    setupNodeEvents(on, config) {
      // Suite boundaries also apply when CYPRESS_specPattern is inherited from CI.
      if (['dpas', 'redsys', 'plugins'].includes(suite)) config.specPattern = specPattern
      config.excludeSpecPattern = excludedSpecs
      if (suite === 'plugins' && config.env.PAYMENT_METHOD !== 'stripe') {
        throw new Error('plugins requires PAYMENT_METHOD=stripe')
      }
      if (suite === 'all' || suite === 'plugins') on('task', pluginTasks())
      return config
    },
    video: true,
    screenshotOnRunFailure: true,
    defaultCommandTimeout: 200000,
    requestTimeout: 200000,
    responseTimeout: 200000,
    env: {
      PAYMENT_METHOD: paymentMethod,
      REDSYS_ORIGIN: process.env.BAE_CB_REDSYS_ORIGIN || 'https://sis-t.redsys.es:25443',
      REDSYS_AUTH_ORIGIN: process.env.BAE_CB_REDSYS_AUTH_ORIGIN || 'https://sis-d.redsys.es'
    }
  }
})
