const http = require('http');

const data = JSON.stringify({ url: 'https://www.youtube.com/watch?v=CmwbKbsda4c' });

const options = {
  hostname: 'localhost',
  port: 3002,
  path: '/api/info',
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
  },
};

const req = http.request(options, (res) => {
  let body = '';
  res.on('data', (chunk) => body += chunk);
  res.on('end', () => console.log('Response:', body));
});

req.on('error', (e) => console.error('Error:', e));
req.write(data);
req.end();
