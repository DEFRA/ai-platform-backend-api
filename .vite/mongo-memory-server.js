import { afterAll, beforeAll } from 'vitest'
import { setup, teardown } from 'vitest-mongodb'

let originalMongoUri

beforeAll(async () => {
  // Setup mongo mock
  await setup({
    binary: {
      version: 'latest'
    },
    serverOptions: {},
    autoStart: false
  })
  originalMongoUri = process.env.MONGO_URI
  process.env.MONGO_URI = globalThis.__MONGO_URI__
})

afterAll(async () => {
  await teardown()

  if (originalMongoUri === undefined) {
    delete process.env.MONGO_URI
  } else {
    process.env.MONGO_URI = originalMongoUri
  }
})
