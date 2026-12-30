const { getMetadata, downloadVideo } = require('./services/ytdlpService');

async function test() {
  try {
    const url = 'https://www.youtube.com/watch?v=CmwbKbsda4c';
    console.log('Fetching metadata for:', url);
    const meta = await getMetadata(url, undefined);
    console.log('Success! Qualities:', meta.qualities.map(q => q.label).join(', '));
  } catch (err) {
    console.error('Failed:', err.message);
  }
}

test();
