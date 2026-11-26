import { ChangeResult } from '../src/dispatch/dispatcher-helpers'
import { OpType, CrmName } from '../src/changes/change'
import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { AppModule } from '../src/app.module'
import { CONFIG, Config } from '../src/config'
import { HUBSPOT_API, SALESFORCE_API } from '../src/crm/crm.module'
import { FakeCrm, fakeHubspot, fakeSalesforce } from '../src/crm/fake/fake-crm'
import { change } from './helpers'

describe('HTTP API', () => {
  let app: INestApplication
  const hsApi = fakeHubspot()

  beforeAll(async () => {
    // no latency, so the first record is done before the next request arrives
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SALESFORCE_API)
      .useValue(fakeSalesforce())
      .overrideProvider(HUBSPOT_API)
      .useValue(hsApi)
      .compile()
    const config = mod.get<Config>(CONFIG)
    config.maxQueuedPerTenant = 2
    config.shutdownGraceMs = 50 // the queue is throttled on purpose, don't wait for it
    config.limits.salesforce = { capacity: 1, perSecond: 0.01 }
    app = mod.createNestApplication()
    await app.init()
  })

  afterAll(() => app.close())

  const body = (id: string, v = 1) => {
    const { receivedAt, ...rest } = change(id, v, OpType.Create, { tenant: 'api' })
    return rest
  }

  it('accepts a valid change', async () => {
    const res = await request(app.getHttpServer()).post('/changes').send(body('a')).expect(202)
    expect(res.body.result).toBe(ChangeResult.Queued)
  })

  it('rejects an invalid one with the schema errors', async () => {
    const bad = { ...body('x'), contact: { ...body('x').contact, email: 'nope' } }
    const res = await request(app.getHttpServer()).post('/changes').send(bad).expect(400)
    expect(res.body.message).toMatch(/failed validation/)
  })

  it('requires a contact for create and update', async () => {
    const { contact, ...noContact } = body('y')
    await request(app.getHttpServer()).post('/changes').send(noContact).expect(400)
  })

  it('answers 429 with Retry-After when the tenant queue is full', async () => {
    await request(app.getHttpServer()).post('/changes').send(body('b')).expect(202)
    await request(app.getHttpServer()).post('/changes').send(body('c')).expect(202)
    const res = await request(app.getHttpServer()).post('/changes').send(body('d')).expect(429)
    expect(res.headers['retry-after']).toBe('1')
  })

  it('takes batches and reports per item', async () => {
    const res = await request(app.getHttpServer())
      .post('/changes/batch')
      .send([body('b', 2), body('e')])
      .expect(202)
    expect(res.body.results).toEqual([ChangeResult.Coalesced, ChangeResult.Full])
  })

  it('shows stats', async () => {
    const res = await request(app.getHttpServer()).get('/stats').expect(200)
    expect(res.body.received).toBeGreaterThan(0)
    expect(res.body.busiestLanes[0]).toMatchObject({ tenant: 'api', crm: CrmName.Salesforce })
  })

  it('routes a change to HubSpot when crm is hubspot', async () => {
    await request(app.getHttpServer())
      .post('/changes')
      .send({ ...body('h1'), crm: CrmName.Hubspot, tenant: 'api-hs' })
      .expect(202)
    await new Promise((r) => setTimeout(r, 50))
    expect((hsApi as FakeCrm).peek('api-hs', 'h1')).toMatchObject({ properties: { ops_id: 'h1' } })
  })

  it('rejects a CRM we have no client for', async () => {
    await request(app.getHttpServer())
      .post('/changes')
      .send({ ...body('z'), crm: 'pipedrive' })
      .expect(400)
  })

  it('reports healthy', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200)
    expect(res.body.status).toBe('ok')
  })
})
