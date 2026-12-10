const { launchApp } = require('../tests/smoke/helpers.cjs')
const http = require('node:http')
;(async () => {
  const server = http.createServer((req, res) => { res.writeHead(200, {'content-type':'application/octet-stream','content-length':'2048'}); res.end(Buffer.alloc(2048, 0x41)) })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  let b
  try {
    b = await launchApp()
    const r = await b.app.evaluate(async ({ session }, origin) => {
      const logs = []
      const s = session.fromPartition('persist:bao-next-pages')
      s.on('will-download', (_ev, item) => { logs.push('WILL-DL ' + item.getFilename()); item.setSavePath(process.env.TEMP + '\\baodl\\y.bin') })
      try { s.downloadURL(origin + '/f.bin'); logs.push('downloadURL called') } catch (e) { logs.push('downloadURL ERR: ' + e.message) }
      await new Promise(r2 => setTimeout(r2, 2500))
      logs.push('alive')
      return logs
    }, `http://127.0.0.1:${port}`)
    console.log(r.join('\n'))
  } catch (err) { console.log('OUTER ERR: ' + err.message) }
  finally { try { await b?.close() } catch {}; server.close() }
})()
