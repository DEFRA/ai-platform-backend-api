// Local development only: plays the GitOps worker's success events, so a
// platform deploy can be watched going through the backend's real SQS and SNS
// adapters against Floci (README, "Test a deploy over SQS locally").
//
//   node scripts/local-gitops-events.js [--interval-seconds 4]
//
// It reads each command the backend publishes from the worker's queue
// (aip_gitops_commands_worker.fifo) and publishes the events the pipeline
// would send, a few seconds apart, to the worker's events topic
// (aip_gitops_events_worker.fifo), as the worker's SNS events publisher does
// (group: the operation; deduplication ID: the event ID). The topic delivers
// them to the backend's queue. Every command and every event is checked
// against the vendored aip.gitops schemas first.
//
// Never run in CI, never imported by src, and it refuses to run against
// anything but Floci. It sends success events only: a failure is corroborated
// against GitHub by the backend, so it cannot be made up here.
import { PublishCommand } from '@aws-sdk/client-sns'
import {
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand
} from '@aws-sdk/client-sqs'
import { createHash } from 'node:crypto'
import { setTimeout as sleepFor } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

import { createSnsClient } from '../src/adapters/sns/sns-client.js'
import { createSqsClient } from '../src/adapters/sqs/sqs-client.js'
import {
  validateCommand,
  validateEvent
} from '../src/contracts/message-validators.js'

const DEFAULT_ENDPOINT = 'http://localhost:4566'
const FLOCI_ACCOUNT = '000000000000'
const WORKER_QUEUE = 'aip_gitops_commands_worker.fifo'
const WORKER_EVENTS_TOPIC = 'aip_gitops_events_worker.fifo'
const DEFAULT_REGION = 'eu-west-2'
const DEFAULT_INTERVAL_SECONDS = 4
const MAX_INTERVAL_SECONDS = 60
const LONG_POLL_SECONDS = 10
const VISIBILITY_TIMEOUT_SECONDS = 60
const FAILED_POLL_PAUSE_MS = 5000
// A fake commit SHA is as long as a Git object name in hex.
const SHA_HEX_LENGTH = 40
const SUBMIT_STATUSES = new Set(['requested', 'committed'])
const APPLY_STATES = new Set(['committed', 'deploying', 'deployed'])
const FLOCI_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', 'floci'])

/**
 * Throws unless the URL is Floci: a localhost address or the compose host
 * `floci`. Only the host name is reported, never the whole URL.
 * @param {string} name - the setting, for the message
 * @param {string} value - the endpoint or queue URL
 */
function assertFlociEndpoint (name, value) {
  let hostname

  try {
    hostname = new URL(value).hostname
  } catch {
    throw new Error(`Refusing to run: ${name} is not a URL`)
  }

  if (!FLOCI_HOSTS.has(hostname)) {
    throw new Error(
      `Refusing to run: ${name} points at ${hostname}, not Floci ` +
        '(localhost or floci)'
    )
  }
}

function intervalMsOf (text) {
  const seconds = Number(text)

  if (!(seconds > 0 && seconds <= MAX_INTERVAL_SECONDS)) {
    throw new Error(
      `--interval-seconds must be above 0 and at most ${MAX_INTERVAL_SECONDS}`
    )
  }

  return seconds * 1000
}

/**
 * The helper's settings from the environment and the arguments, refusing
 * anything that is not Floci. The names are the backend's own, so the same
 * shell serves both.
 * @param {{env?: Record<string, string|undefined>, argv?: string[]}} [input]
 * @returns {{
 *   sqsEndpoint: string,
 *   snsEndpoint: string,
 *   queueUrl: string,
 *   topicArn: string,
 *   intervalMs: number
 * }}
 */
function optionsOf ({ env = process.env, argv = [] } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'interval-seconds': {
        type: 'string',
        default: String(DEFAULT_INTERVAL_SECONDS)
      }
    }
  })
  const sqsEndpoint = env.AWS_SQS_ENDPOINT || DEFAULT_ENDPOINT
  const snsEndpoint = env.AWS_SNS_ENDPOINT || DEFAULT_ENDPOINT
  const region = env.AWS_REGION || DEFAULT_REGION
  const queueUrl =
    env.GITOPS_WORKER_QUEUE_URL ||
    `${sqsEndpoint.replace(/\/$/, '')}/${FLOCI_ACCOUNT}/${WORKER_QUEUE}`
  const topicArn =
    env.GITOPS_WORKER_EVENTS_TOPIC_ARN ||
    `arn:aws:sns:${region}:${FLOCI_ACCOUNT}:${WORKER_EVENTS_TOPIC}`

  assertFlociEndpoint('AWS_SQS_ENDPOINT', sqsEndpoint)
  assertFlociEndpoint('AWS_SNS_ENDPOINT', snsEndpoint)
  assertFlociEndpoint('the worker queue URL', queueUrl)

  return {
    sqsEndpoint,
    snsEndpoint,
    queueUrl,
    topicArn,
    intervalMs: intervalMsOf(values['interval-seconds'])
  }
}

/**
 * The statuses a command leads to, in pipeline order: a submit (or a
 * reconcile of a requested operation) goes all the way, an apply (or a
 * reconcile of a committed operation or later) is applied; anything else, and
 * an apply for no operation, leads to none.
 * @param {{type: string, state?: string, operationId: string|null}} command
 * @returns {string[]}
 */
function statusesOf (command) {
  if (command.operationId === null) {
    return []
  }

  if (
    command.type === 'submit' ||
    (command.type === 'reconcile' && command.state === 'requested')
  ) {
    return ['requested', 'committed', 'deploying', 'deployed']
  }

  if (
    command.type === 'apply' ||
    (command.type === 'reconcile' && APPLY_STATES.has(command.state))
  ) {
    return ['deploying', 'deployed']
  }

  return []
}

/**
 * The FIFO group of an event, as the worker's events publisher: the operation.
 * @param {{operationId: string}} event
 * @returns {string}
 */
function eventGroupId ({ operationId }) {
  return operationId
}

// The same fake commit for every event of an operation. The commit does not
// exist on GitHub: that is what the helper's README section says it limits.
function fakeShaOf (operationId) {
  return createHash('sha256')
    .update(operationId)
    .digest('hex')
    .slice(0, SHA_HEX_LENGTH)
}

function factsOf (status, { sha, committedAt }) {
  if (status === 'requested') {
    return {}
  }

  return {
    commitSha: sha,
    committedAt,
    ...(status === 'deployed' ? { appliedSha: sha, resources: [] } : {})
  }
}

/**
 * Builds the events a command leads to, one status at a time. Run IDs rise
 * as GitHub's do, one for the submit run and one for the apply run, and the
 * event is stamped when it is built, so build each just before it is sent.
 * @param {object} command - a valid aip.gitops.command/1
 * @param {() => number} [now]
 * @returns {{statuses: string[], build: (status: string) => object}}
 */
function createEventBuilder (command, now = Date.now) {
  const sha = fakeShaOf(command.operationId ?? '')
  const submitRunId = now()
  const runIds = { submit: submitRunId, apply: submitRunId + 1 }
  let committedAt = null

  return {
    statuses: statusesOf(command),
    build (status) {
      const source = SUBMIT_STATUSES.has(status) ? 'submit' : 'apply'
      const runId = runIds[source]

      if (status === 'committed' || committedAt === null) {
        committedAt = new Date(now()).toISOString()
      }

      return {
        schema: 'aip.gitops.event/1',
        eventId: `${command.operationId}:${status}:${runId}:1`,
        environment: command.environment,
        team: command.team,
        path: command.path,
        // Only a submit says what it does; an apply is for what was submitted.
        action: command.action ?? 'write',
        status,
        timestamp: new Date(now()).toISOString(),
        source,
        requestedBy: command.requestedBy,
        repository: command.repository,
        traceparent: command.traceparent ?? null,
        cdpRequestId: command.cdpRequestId ?? null,
        operationId: command.operationId,
        runId,
        runAttempt: 1,
        runUrl: `https://github.com/${command.repository}/actions/runs/${runId}`,
        ...factsOf(status, { sha, committedAt })
      }
    }
  }
}

/**
 * Sends the events a command leads to, each an interval after the last.
 * @param {object} params
 * @param {object} params.command - a valid aip.gitops.command/1
 * @param {(event: object) => Promise<void>} params.publish
 * @param {(ms: number) => Promise<unknown>} params.sleep - rejects to stop
 * @param {number} params.intervalMs
 * @param {(line: string) => void} params.log
 * @param {() => number} [params.now]
 */
async function playCommand ({
  command,
  publish,
  sleep,
  intervalMs,
  log,
  now = Date.now
}) {
  const { statuses, build } = createEventBuilder(command, now)

  if (statuses.length === 0) {
    log(
      `Nothing to send for ${command.type} (operation ` +
        `${command.operationId ?? 'none'})`
    )

    return
  }

  for (const status of statuses) {
    await sleep(intervalMs) // NOSONAR: the events must arrive in pipeline order

    const event = build(status)
    const { valid, errors } = validateEvent(event)

    if (!valid) {
      throw new Error(`The ${status} event is not valid: ${errors.join('; ')}`)
    }

    await publish(event) // NOSONAR: the events must arrive in pipeline order
    log(`Sent ${status} for operation ${command.operationId}`)
  }
}

/**
 * Takes one message off the worker queue: a command that is not JSON or does
 * not match the schema is dropped with a line saying why; any other is
 * deleted from the queue and its events follow in the background through
 * `start`. The command's document is never logged.
 * @param {object} params
 * @param {{Body?: string}} params.message
 * @param {() => Promise<void>} params.acknowledge
 * @param {(command: object) => void} params.start
 * @param {(line: string) => void} params.log
 */
async function takeMessage ({ message, acknowledge, start, log }) {
  await acknowledge()

  let command

  try {
    command = JSON.parse(message.Body)
  } catch {
    log('Dropped a message that is not JSON')

    return
  }

  const { valid, errors } = validateCommand(command)

  if (!valid) {
    log(`Dropped a command that is not valid: ${errors.join('; ')}`)

    return
  }

  log(
    'Received ' +
      `${command.type}${command.state ? ` from ${command.state}` : ''} ` +
      `for operation ${command.operationId ?? 'none'} ` +
      `(${command.environment}/${command.team ?? 'environment'})`
  )
  start(command)
}

async function failFastUnlessQueueExists (sqs, queueUrl) {
  try {
    await sqs.send(
      new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: [] })
    )
  } catch (error) {
    throw new Error(
      'Cannot reach the worker queue (is Floci up with ' +
        `compose/floci/start.d/20-gitops-queues.sh run?): ${error.message}`
    )
  }
}

/**
 * Reads commands from the worker queue until the signal aborts.
 * @param {ReturnType<typeof optionsOf>} options
 * @param {{signal: AbortSignal, log?: (line: string) => void}} run
 */
async function run (options, { signal, log = console.log }) {
  const sqs = createSqsClient({ endpoint: options.sqsEndpoint })
  const sns = createSnsClient({ endpoint: options.snsEndpoint })
  const sleep = (ms) => sleepFor(ms, undefined, { signal })
  const publish = (event) =>
    sns.send(
      new PublishCommand({
        TopicArn: options.topicArn,
        Message: JSON.stringify(event),
        MessageGroupId: eventGroupId(event),
        MessageDeduplicationId: event.eventId
      })
    )
  const start = (command) => {
    playCommand({
      command,
      publish,
      sleep,
      intervalMs: options.intervalMs,
      log
    }).catch((error) => {
      if (!signal.aborted) {
        log(`Could not send an event: ${error.message}`)
      }
    })
  }

  await failFastUnlessQueueExists(sqs, options.queueUrl)
  log(
    "Playing the worker's success events for commands on " +
      `${WORKER_QUEUE}, ${options.intervalMs / 1000} s apart. Ctrl+C ` +
      'stops.'
  )

  while (!signal.aborted) {
    try {
      const { Messages = [] } = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: options.queueUrl,
          MaxNumberOfMessages: 1,
          WaitTimeSeconds: LONG_POLL_SECONDS,
          VisibilityTimeout: VISIBILITY_TIMEOUT_SECONDS
        }),
        { abortSignal: signal }
      )

      for (const message of Messages) {
        await takeMessage({
          message,
          acknowledge: () =>
            sqs.send(
              new DeleteMessageCommand({
                QueueUrl: options.queueUrl,
                ReceiptHandle: message.ReceiptHandle
              })
            ),
          start,
          log
        }) // NOSONAR: one message at a time
      }
    } catch (error) {
      if (!signal.aborted) {
        log(`Could not read the worker queue: ${error.message}`)
        await sleepFor(FAILED_POLL_PAUSE_MS, undefined, { signal }).catch(
          () => {}
        )
      }
    }
  }
}

async function main () {
  const controller = new AbortController()

  process.once('SIGINT', () => controller.abort())

  try {
    await run(optionsOf({ argv: process.argv.slice(2) }), {
      signal: controller.signal
    })
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main()
}

export {
  assertFlociEndpoint,
  optionsOf,
  statusesOf,
  eventGroupId,
  createEventBuilder,
  playCommand,
  takeMessage,
  run
}
