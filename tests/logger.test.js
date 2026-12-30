const http = require('http');
const { Writable } = require('stream');
const axios = require('axios');
const winston = require('winston');
const logger = require('../src/utils/logger');

const KEY = 'test-key-123';

describe('logger', () => {
  let server;
  let url;
  let output;
  let transport;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(500, { 'set-cookie': 'session=test-cookie' });
      res.end('{"message":"Internal server error"}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}/messages`;
  });

  afterAll(() => new Promise(resolve => server.close(resolve)));

  beforeEach(() => {
    output = '';
    const stream = new Writable({ write(chunk, encoding, done) { output += chunk; done(); } });
    transport = new winston.transports.Stream({ stream });
    logger.add(transport);
  });

  afterEach(() => logger.remove(transport));

  const failedRequest = (target = url, options = {}) =>
    axios.get(target, { headers: { 'x-glacier-api-key': KEY }, params: { token: KEY }, ...options })
      .then(() => { throw new Error('request should fail'); }, error => error);

  const expectNoSecrets = () => {
    expect(output).not.toContain(KEY);
    expect(output).not.toContain('test-cookie');
    expect(output.length).toBeLessThan(3000);
  };

  it('logs a failed request without its headers, query or response', async () => {
    logger.error('Update failed:', await failedRequest());

    expectNoSecrets();
    expect(output).toContain('Update failed: Request failed with status code 500');
    expect(output).toContain('"status": 500');
    expect(output).toContain(`"url": "${url}"`);
    expect(output).toContain('"stack"');
  });

  it('does the same for an error passed inside an object', async () => {
    logger.error('Update failed', { chainId: '1', error: await failedRequest() });

    expectNoSecrets();
    expect(output).toContain('"chainId": "1"');
    expect(output).toContain('Request failed with status code 500');
    expect(output).toContain('"status": 500');
  });

  it('does the same when no response came back', async () => {
    logger.error('Update failed:', await failedRequest('http://127.0.0.1:1/messages', { proxy: false }));

    expectNoSecrets();
    expect(output).toContain('ECONNREFUSED');
  });

  it('does the same when only the error is logged', async () => {
    logger.error(await failedRequest());

    expectNoSecrets();
    expect(output).toContain('Request failed with status code 500');
  });

  it('redacts secrets in other objects and keeps the rest', () => {
    logger.info('Settings', { headers: { Authorization: KEY }, hasApiKey: true, chainId: '1' });

    expectNoSecrets();
    expect(output).toContain('"Authorization": "[Redacted]"');
    expect(output).toContain('"hasApiKey": true');
    expect(output).toContain('"chainId": "1"');
  });
});
