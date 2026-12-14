import nock from 'nock'

import {
  createCollector,
  runInScope
} from '../../../../src/common/helpers/logging/call-collector.js'
import { readRequest } from '../../../fixtures/nock-request.js'
// The repo's global test setup (.vite/setup-files.js) replaces global.fetch
// with vitest-fetch-mock for every file - undo that here so nock sees the
// SDK's requests.
const realFetch = globalThis.fetch

beforeAll(() => {
  vi.stubGlobal('fetch', realFetch)
})

afterAll(() => {
  vi.unstubAllGlobals()
})

const { createSnsClient } =
  await import('../../../../src/adapters/sns/sns-client.js')
const { createSnsCommandPublisher } =
  await import('../../../../src/adapters/sns/sns-command-publisher.js')
const { describeCommandPublisherContract } =
  await import('../../../fixtures/command-publisher-contract.js')
const { exampleCommand } = await import('../../../fixtures/gitops-messages.js')

const ENDPOINT = 'http://sns.test:4566'
const TOPIC_ARN = 'arn:aws:sns:eu-west-2:000000000000:commands.fifo'

function createPublisher () {
  return createSnsCommandPublisher({
    client: createSnsClient({ endpoint: ENDPOINT, region: 'eu-west-2' }),
    topicArn: TOPIC_ARN
  })
}

// SNS speaks the AWS query protocol: a form-encoded body, an XML reply.
function accepted () {
  return `<PublishResponse xmlns="http://sns.amazonaws.com/doc/2010-03-31/">
  <PublishResult>
    <MessageId>message-1</MessageId>
    <SequenceNumber>1</SequenceNumber>
  </PublishResult>
  <ResponseMetadata><RequestId>request-1</RequestId></ResponseMetadata>
</PublishResponse>`
}

function replyAccepted (captured) {
  return nock(ENDPOINT)
    .post('/')
    .reply(async (request) => {
      captured?.push((await readRequest(request)).body)

      return [200, accepted()]
    })
}

function replyFailed () {
  return nock(ENDPOINT)
    .post('/')
    .reply(
      404,
      `<ErrorResponse xmlns="http://sns.amazonaws.com/doc/2010-03-31/">
  <Error>
    <Type>Sender</Type>
    <Code>NotFound</Code>
    <Message>Topic does not exist</Message>
  </Error>
  <RequestId>request-1</RequestId>
</ErrorResponse>`
    )
}

afterEach(() => {
  nock.cleanAll()
})

describeCommandPublisherContract('sns (nocked endpoint)', createPublisher, {
  arrange () {
    nock(ENDPOINT).persist().post('/').reply(200, accepted)
  },
  failTransport () {
    nock.cleanAll()
    replyFailed()
  }
})

describe('the SNS command publisher', () => {
  test(
    'publishes the command to the topic with its group and deduplication ' +
      'ids',
    async () => {
      const captured = []
      const command = exampleCommand()

      replyAccepted(captured)

      await createPublisher().publish(command)

      expect(captured).toEqual([
        {
          Action: 'Publish',
          Version: '2010-03-31',
          TopicArn: TOPIC_ARN,
          Message: JSON.stringify(command),
          MessageGroupId: 'infradev/alpha',
          MessageDeduplicationId: command.commandId
        }
      ])
    }
  )

  test(
    'uses the environment alone as ' +
      'the group of a command with no ' +
      'team',
    async () => {
      const captured = []
      const apply = exampleCommand({
        type: 'apply',
        operationId: null,
        team: null,
        path: null
      })

      for (const field of ['action', 'document', 'expectedRevision']) {
        delete apply[field]
      }

      replyAccepted(captured)

      await createPublisher().publish(apply)

      expect(captured[0].MessageGroupId).toBe('infradev')
    }
  )

  test('propagates the SDK error when SNS rejects the message', async () => {
    replyFailed()

    await expect(createPublisher().publish(exampleCommand())).rejects.toThrow(
      'Topic does not exist'
    )
  })

  test(
    'sends nothing and does not name the document when the command is ' +
      'invalid',
    async () => {
      const scope = replyAccepted()
      const command = exampleCommand({ unexpected: true })

      const error = await createPublisher()
        .publish(command)
        .catch((caught) => caught)

      expect(error.code).toBe('invalid-command')
      expect(error.message).toContain('must NOT have additional properties')
      expect(error.message).not.toContain(command.document)
      expect(scope.isDone()).toBe(false)
    }
  )
})

describe('the SNS command publisher observes the publish', () => {
  async function observed (work) {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() }
    const error = await runInScope(
      createCollector({ logger }),
      work
    ).then(
      () => undefined,
      (caught) => caught
    )

    return {
      error,
      lines: [...logger.debug.mock.calls, ...logger.warn.mock.calls].map(
        ([fields]) => fields
      )
    }
  }

  test('writes a success line with the status SNS answered', async () => {
    replyAccepted()

    const { lines } = await observed(() =>
      createPublisher().publish(exampleCommand())
    )

    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      event: { action: 'sns.publish', outcome: 'success' },
      http: { response: { status_code: 200 } }
    })
  })

  test('writes a failure line when SNS rejects, with no message', async () => {
    replyFailed()
    const command = exampleCommand()

    const { error, lines } = await observed(() =>
      createPublisher().publish(command)
    )

    expect(error.message).toContain('Topic does not exist')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      event: {
        action: 'sns.publish',
        outcome: 'failure',
        reason: 'http_error'
      },
      http: { response: { status_code: 404 } },
      error: { type: 'NotFoundException' }
    })
    expect(JSON.stringify(lines)).not.toMatch(
      /Topic does not exist|infradev|alpha/
    )
  })

  test('writes nothing for a command refused before it is sent', async () => {
    const scope = replyAccepted()

    const { error, lines } = await observed(() =>
      createPublisher().publish(exampleCommand({ unexpected: true }))
    )

    expect(error.code).toBe('invalid-command')
    expect(lines).toEqual([])
    expect(scope.isDone()).toBe(false)
  })
})

describe('the SNS client', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test(
    'targets the given endpoint and region, with the standard test ' +
      'credentials for a local topic',
    async () => {
      vi.stubEnv('AWS_ACCESS_KEY_ID', undefined)
      vi.stubEnv('AWS_SECRET_ACCESS_KEY', undefined)

      const client = createSnsClient({
        endpoint: ENDPOINT,
        region: 'eu-west-1'
      })

      expect(await client.config.region()).toBe('eu-west-1')
      expect((await client.config.endpoint()).hostname).toBe('sns.test')
      expect(await client.config.credentials()).toMatchObject({
        accessKeyId: 'test',
        secretAccessKey: 'test'
      })
    }
  )

  test(
    'uses the AWS endpoint and the default credential provider chain when ' +
      'no endpoint is given',
    async () => {
      vi.stubEnv('AWS_ACCESS_KEY_ID', 'chain-key')
      vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'chain-secret')
      vi.stubEnv('AWS_REGION', 'eu-west-2')

      const headers = []

      nock('https://sns.eu-west-2.amazonaws.com')
        .post('/')
        .reply(async (request) => {
          headers.push((await readRequest(request)).headers)
          return [200, accepted()]
        })

      await createSnsCommandPublisher({
        client: createSnsClient(),
        topicArn: TOPIC_ARN
      }).publish(exampleCommand())

      expect(headers[0].authorization).toContain('Credential=chain-key/')
    }
  )
})
