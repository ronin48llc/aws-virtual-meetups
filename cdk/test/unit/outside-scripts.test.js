const fs = require('fs');
const path = require('path');

const FRONTEND = path.join(__dirname, '../../../frontend');
const HOSTS = /https:\/\/(?:cdn\.jsdelivr\.net|web-broadcast\.live-video\.net)[^"'\s)]*/g;

function sources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(file);
    return /\.(js|html)$/.test(entry.name) ? [file] : [];
  });
}

const urls = sources(FRONTEND).flatMap((file) => fs.readFileSync(file, 'utf8').match(HOSTS) || []);

test('finds the outside scripts the site loads', () => {
  expect(urls.length).toBeGreaterThanOrEqual(4);
});

// A floating version (@1, @latest) lets a new release run on the live site
// without a review or a deploy.
test.each(urls)('%s names one exact version', (url) => {
  expect(url).toMatch(/(?:@|\/)\d+\.\d+\.\d+\//);
});
