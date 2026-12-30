import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import cors from 'cors'
import express from 'express'
import { ApolloServer } from '@apollo/server'
import { expressMiddleware } from '@as-integrations/express5'
import { ApolloServerPluginDrainHttpServer } from '@apollo/server/plugin/drainHttpServer'
import { GraphQLError } from 'graphql'
import { gitRepositoryInfo } from '../../../../plugins/dsh-graphkoda/lib/code-graph.js'
import { createRequestContext, createResolvers } from './resolvers.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const schemaPath = path.resolve(here, '../../../../graphkoda.schema.graphql')

export async function createGraphKodaServer(options = {}) {
  const requestedRepo = path.resolve(options.repoPath || process.env.GRAPHKODA_REPO || process.cwd())
  const info = gitRepositoryInfo(requestedRepo)
  const cfg = {
    repoPath: info.root,
    projectId: options.projectId || process.env.GRAPHKODA_PROJECT_ID || path.basename(info.root),
    intentBranch: options.intentBranch || process.env.GRAPHKODA_INTENT_BRANCH || 'graphkoda/intent',
    intentRoot: options.intentRoot || process.env.GRAPHKODA_INTENT_ROOT || '.graphkoda/intent',
    requiredChecks: options.requiredChecks || ['markers.parse', 'graph.integrity'],
    authorName: options.authorName || 'GraphKoda API',
    authorEmail: options.authorEmail || 'graphkoda@local',
    apiToken: options.apiToken || process.env.GRAPHKODA_API_TOKEN || null,
  }
  if (options.apiToken === undefined && process.env.GRAPHKODA_API_TOKEN) cfg.apiToken = process.env.GRAPHKODA_API_TOKEN
  const typeDefs = fs.readFileSync(schemaPath, 'utf8')
  const app = express()
  const httpServer = http.createServer(app)
  const apollo = new ApolloServer({
    typeDefs,
    resolvers: createResolvers(),
    introspection: options.introspection ?? process.env.NODE_ENV !== 'production',
    plugins: [ApolloServerPluginDrainHttpServer({ httpServer })],
    formatError: (formatted, error) => {
      const code = error.extensions?.code || formatted.extensions?.code
      return {
        message: formatted.message,
        path: formatted.path,
        locations: formatted.locations,
        extensions: {
          ...(code ? { code } : {}),
        },
      }
    },
  })
  await apollo.start()

  app.use(cors())
  app.get('/health', (_request, response) => {
    response.json({
      ok: true,
      service: 'graphkoda-api',
      projectId: cfg.projectId,
      repoPath: cfg.repoPath,
      graphql: '/graphql',
    })
  })
  app.use(
    '/graphql',
    express.json(),
    expressMiddleware(apollo, {
      context: async ({ req }) => {
        const header = req.headers.authorization
        const bearer = typeof header === 'string' && header.toLowerCase().startsWith('bearer ')
          ? header.slice(7).trim()
          : null
        const token = req.headers['x-graphkoda-token'] || bearer
        if (cfg.apiToken && token !== cfg.apiToken) {
          throw new GraphQLError('Unauthorized GraphKoda API request', {
            extensions: { code: 'UNAUTHENTICATED', http: { status: 401 } },
          })
        }
        return createRequestContext(cfg)
      },
    }),
  )

  const host = options.host || process.env.GRAPHKODA_HOST || '127.0.0.1'
  const port = options.port ?? Number(process.env.GRAPHKODA_PORT || 4310)
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(port, host, resolve)
  })
  const address = httpServer.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}/graphql`
  return {
    app,
    httpServer,
    apollo,
    config: cfg,
    url,
    async close() {
      await apollo.stop()
      await new Promise(resolve => httpServer.close(resolve))
    },
  }
}

function parseCli(argv) {
  const result = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    const next = argv[index + 1]
    if (token === '--repo' && next) { result.repoPath = next; index += 1 }
    else if (token === '--port' && next) { result.port = Number(next); index += 1 }
    else if (token === '--host' && next) { result.host = next; index += 1 }
    else if (token === '--token' && next) { result.apiToken = next; index += 1 }
    else if (token === '--project' && next) { result.projectId = next; index += 1 }
  }
  return result
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) {
  const cli = parseCli(process.argv.slice(2))
  const server = await createGraphKodaServer(cli)
  console.log(`GraphKoda GraphQL API listening at ${server.url}`)
  console.log(`Project: ${server.config.projectId} (${server.config.repoPath})`)
  const shutdown = async () => {
    await server.close()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}
