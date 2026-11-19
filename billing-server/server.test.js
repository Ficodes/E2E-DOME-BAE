const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')

test('Stripe recurring attempts persist failure through confirmation and allow a later successful retry', async (t) => {
  const server = spawn(process.execPath, ['server.js'], { cwd: __dirname, stdio: 'pipe' })
  t.after(() => server.kill())
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Billing mock startup timed out')), 10000)
    server.once('error', reject)
    server.once('exit', code => { clearTimeout(timer); reject(new Error(`Billing mock exited: ${code}`)) })
    server.stdout.on('data', data => {
      if (data.toString().includes('Billing server running')) { clearTimeout(timer); resolve() }
    })
  })
  async function request(path, data) {
    const response = await fetch(`http://127.0.0.1:4201${path}`, data === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(data)
    })
    assert.equal(response.status, 200)
    return response.json()
  }
  await request('/stripe/set-recurring-status/requires_payment_method')
  const failed = await request('/v1/payment_intents', { amount: '629', currency: 'eur', customer: 'cus_test', payment_method: 'pm_test', confirm: 'false' })
  assert.equal(failed.status, 'requires_payment_method')
  assert.equal((await request(`/v1/payment_intents/${failed.id}/confirm`, { off_session: 'true' })).status, 'requires_payment_method')
  assert.equal((await request(`/v1/payment_intents/${failed.id}`)).status, 'requires_payment_method')
  const retry = await request('/v1/payment_intents', { amount: '629', currency: 'eur', customer: 'cus_test', payment_method: 'pm_test', confirm: 'false' })
  assert.notEqual(retry.id, failed.id)
  const confirmed = await request(`/v1/payment_intents/${retry.id}/confirm`, { off_session: 'true' })
  assert.equal(confirmed.status, 'succeeded')
  assert.equal(confirmed.amount, 629)
  assert.equal(confirmed.customer, failed.customer)
  assert.equal(confirmed.payment_method, failed.payment_method)
  assert.equal((await fetch('http://127.0.0.1:4201/v1/payment_intents/missing/confirm', { method: 'POST' })).status, 404)
})
