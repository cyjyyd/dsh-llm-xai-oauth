
    import { createServer } from 'node:http'
    import { refreshStoredTokens } from '../lib/oauth.js'
    const hits = []
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        hits.push(body)
        setTimeout(() => {
          response.setHeader('content-type', 'application/json')
          response.end(JSON.stringify({ access_token: 'new-' + hits.length, refresh_token: 'rotated-' + hits.length, expires_in: 3600 }))
        }, 150)
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const config = {
      authBase: 'http://127.0.0.1:' + server.address().port, tokenPath: '/token', deviceCodePath: '/device',
      clientId: 'client', scope: 'openid', authFile: "C:\\Users\\appla\\AppData\\Local\\Temp\\dsh-xai-lock-3RTqdy\\auth.json", grokCliAuthFile: "C:\\Users\\appla\\AppData\\Local\\Temp\\dsh-xai-lock-3RTqdy\\missing.json",
      configFile: "C:\\Users\\appla\\AppData\\Local\\Temp\\dsh-xai-lock-3RTqdy\\config.json",
    }
    const first = refreshStoredTokens(config)
    await new Promise(resolve => setTimeout(resolve, 30))
    const second = await refreshStoredTokens(config)
    const refreshed = await first
    console.log(JSON.stringify({ hits: hits.length, same: refreshed.accessToken === second.accessToken }))
    server.close()
  