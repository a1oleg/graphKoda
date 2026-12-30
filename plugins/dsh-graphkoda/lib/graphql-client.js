export function createGraphqlClient(config) {
  const endpoint = config.endpoint || config.graphqlEndpoint
  if (!endpoint) return null
  return async function graphql(query, variables = {}) {
    const headers = { 'content-type': 'application/json' }
    if (config.apiToken) headers['x-graphkoda-token'] = config.apiToken
    let response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, variables }),
      })
    } catch (error) {
      throw new Error(`GraphKoda GraphQL endpoint unavailable at ${endpoint}: ${error.message}`)
    }
    let body
    try {
      body = await response.json()
    } catch {
      throw new Error(`GraphKoda GraphQL endpoint returned non-JSON (HTTP ${response.status})`)
    }
    if (!response.ok && !body.errors) {
      throw new Error(`GraphKoda GraphQL endpoint returned HTTP ${response.status}`)
    }
    if (body.errors && body.errors.length) {
      throw new Error(body.errors.map(error => error.message).join('; '))
    }
    return body.data
  }
}

export function taskIdFromGraphqlId(id) {
  const text = String(id || '')
  const marker = ':task:'
  const index = text.lastIndexOf(marker)
  return index >= 0 ? text.slice(index + marker.length) : text
}
