'use strict';

const { test, expect } = require('@playwright/test');
const { installMocks } = require('../support/mocks');
const { seedAuth } = require('../support/auth');
const { homeEvents, scheduledEvent, hoursFromNow, hoursAgo } = require('../fixtures/events');

const pastEvent = (id, title, scheduledStart, description = '') =>
  ({ eventId: id, title, description, status: 'ended', scheduledStart, durationMinutes: 60 });

const titles = (page) => page.locator('#sessions-list .session__title');
const topOf = (page, selector) =>
  page.locator(selector).evaluate((el) => Math.round(el.getBoundingClientRect().top));
const navHeight = (page) =>
  page.locator('.nav').evaluate((el) => Math.round(el.getBoundingClientRect().height));

test.describe('Home / session list', () => {
  test('renders the hero, the hosting section and the volunteer footer', async ({ page }) => {
    await installMocks(page, { events: homeEvents });
    await page.goto('/');
    await expect(
      page.getByRole('heading', { name: 'A user group you can attend from the couch', level: 1 })
    ).toBeVisible();
    await expect(page.locator('footer')).toContainText('not by Amazon Web Services');
  });

  test('lists live, then upcoming soonest first, then past newest first', async ({ page }) => {
    await installMocks(page, {
      pageSize: 10,
      events: [...homeEvents, pastEvent('evt-older', 'Older Summit', hoursAgo(500))],
    });
    await page.goto('/');
    await expect(titles(page)).toHaveText([
      'Live Keynote', 'Lambda Patterns', 'EventBridge Workshop', 'S3 Security',
      'IAM Foundations', 'Past Summit', 'Older Summit',
    ]);
    await expect(page.locator('.session').nth(0)).toContainText('Live now');
    await expect(page.locator('.session').nth(1).locator('.session__status')).toHaveText('Upcoming');
    await expect(page.locator('.session').nth(1).locator('.session__time')).toHaveText(/day.* [AP]M .*, 1h$/);
    await expect(page.locator('.session').nth(5).locator('.session__status')).toHaveCount(0);
  });

  test('"Nothing is on the calendar" shows only when no session is coming up', async ({ page }) => {
    await installMocks(page, { events: homeEvents });
    await page.goto('/');
    await expect(titles(page).first()).toBeVisible();
    await expect(page.locator('#sessions-note')).toBeHidden();
  });

  test('with only past sessions, a visitor is offered sign-up from the empty state', async ({ page }) => {
    await installMocks(page, { events: [pastEvent('evt-1', 'Past Summit', hoursAgo(48))] });
    await page.goto('/');
    await expect(page.locator('#sessions-note')).toContainText('Nothing is on the calendar right now');
    await page.locator('#sessions-note').getByRole('button', { name: 'Sign up' }).click();
    await expect(page.locator('#auth-name')).toBeVisible();
  });

  test('a signed-in member is not asked to sign up again, and is after signing out', async ({ page }) => {
    await installMocks(page, { events: [pastEvent('evt-1', 'Past Summit', hoursAgo(48))] });
    await seedAuth(page, { role: 'member' });
    await page.goto('/');
    await expect(page.locator('#sessions-note')).toContainText('Check back for the next one');
    await expect(page.locator('#sessions-note button')).toHaveCount(0);

    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.locator('#sessions-note button')).toBeVisible();
  });

  test('a scheduled session that never ran is not advertised as upcoming', async ({ page }) => {
    await installMocks(page, {
      events: [{ ...scheduledEvent, scheduledStart: hoursAgo(50), scheduledEnd: hoursAgo(49) }],
    });
    await page.goto('/');
    await expect(titles(page)).toHaveText(['CDK Deep Dive']);
    await expect(page.locator('.session__status')).toHaveCount(0);
    await expect(page.locator('#sessions-note')).toBeVisible();
  });

  test('dates carry a year only when the list is not all from this year', async ({ page }) => {
    const year = new Date().getFullYear();
    await installMocks(page, { events: [pastEvent('evt-1', 'This Year', `${year}-01-01T18:00:00.000Z`)] });
    await page.goto('/');
    await expect(titles(page).first()).toBeVisible();
    await expect(page.locator('.session__year')).toHaveCount(0);

    await installMocks(page, {
      events: [
        pastEvent('evt-1', 'This Year', `${year}-01-01T18:00:00.000Z`),
        pastEvent('evt-2', 'Last Year', `${year - 1}-06-10T18:00:00.000Z`),
      ],
    });
    await page.reload();
    await expect(page.locator('.session__year')).toHaveText([String(year), String(year - 1)]);
  });

  test('long descriptions are shortened at a sentence, and markup is not executed', async ({ page }) => {
    const filler = ' Filler words that go on for quite a while'.repeat(8) + '.';
    await installMocks(page, {
      events: [
        pastEvent('evt-1', 'Sentences', hoursAgo(1), 'First one ends here.Second runs on. Third one fits.' + filler),
        pastEvent('evt-2', 'One long sentence', hoursAgo(2), 'word '.repeat(100)),
        pastEvent('evt-3', '<img src=x onerror=alert(1)>', hoursAgo(3), '<b>bold</b>'),
      ],
    });
    await page.goto('/');
    const summaries = page.locator('.session__summary');
    await expect(summaries.nth(0)).toHaveText('First one ends here.Second runs on. Third one fits.');
    await expect(summaries.nth(1)).toHaveText(/word…$/);
    await expect(summaries.nth(2)).toHaveText('<b>bold</b>');
    await expect(page.locator('.landing img')).toHaveCount(0);
  });

  test('search covers titles and full descriptions, in every phase and in Popular', async ({ page }) => {
    const long = 'Opening line that fills the row. '.repeat(8) + 'Mentions Kinesis near the end.';
    await installMocks(page, {
      pageSize: 10,
      events: [...homeEvents, pastEvent('evt-k', 'Streaming', hoursAgo(300), long)],
    });
    await page.goto('/');
    await expect(titles(page)).toHaveCount(7);
    const search = page.getByRole('searchbox', { name: 'Search sessions' });

    await search.fill('LAMBDA');
    await expect(titles(page)).toHaveText(['Lambda Patterns']);
    await expect(page.locator('#popular-list .session__title')).toHaveText(['Lambda Patterns']);

    await search.fill('kinesis');
    await expect(titles(page)).toHaveText(['Streaming']);

    await search.fill('<b>nope</b>');
    await expect(titles(page)).toHaveCount(0);
    await expect(page.locator('#sessions-note')).toHaveText('No sessions match “<b>nope</b>”.');
    await expect(page.locator('#popular')).toBeHidden();

    await search.fill('');
    await expect(titles(page)).toHaveCount(7);
    await expect(page.locator('#sessions-note')).toBeHidden();
  });

  test('a search with no match says when older sessions are still unloaded', async ({ page }) => {
    await installMocks(page, { events: homeEvents, pageSize: 3 });
    await page.goto('/');
    await expect(titles(page)).toHaveCount(3);
    await page.getByRole('searchbox').fill('summit');
    await expect(page.locator('#sessions-note')).toContainText('Load more to search older ones');
    await page.getByRole('button', { name: 'Load more' }).click();
    await expect(titles(page)).toHaveText(['Past Summit']);
  });

  test('Popular lists the three sessions with the most sign-ups', async ({ page }) => {
    await installMocks(page, { events: homeEvents, pageSize: 10 });
    await page.goto('/');
    await expect(page.locator('#popular-list .session__title')).toHaveText(['Past Summit', 'Live Keynote', 'IAM Foundations']);
  });

  test('"Host a session" opens a started GitHub issue for visitors and members', async ({ page }) => {
    await installMocks(page, { events: homeEvents });
    await page.goto('/');
    const repo = 'https://github.com/ronin48llc/aws-virtual-meetups';
    await expect(page.getByRole('link', { name: 'our page on GitHub' })).toHaveAttribute('href', repo);
    const href = await page.getByRole('link', { name: 'Host a session' }).getAttribute('href');
    expect(href.startsWith(repo + '/issues/new?')).toBe(true);
    expect(new URL(href).searchParams.get('title')).toBe('Host a session');
    expect(new URL(href).searchParams.get('body')).toContain('User group:\nTopic:');

    await seedAuth(page, { role: 'member' });
    await page.goto('/#/manage');
    await page.reload();
    await expect(page.getByRole('link', { name: 'contact us on GitHub' })).toHaveAttribute('href', href);
  });

  test('organizers can create and host directly, members do not get the button', async ({ page, browser }) => {
    await installMocks(page, { events: homeEvents });
    await seedAuth(page, { role: 'organizer' });
    await page.goto('/');
    await expect(page.getByRole('link', { name: 'Create event' })).toHaveAttribute('href', '#/manage');
    await expect(page.getByRole('link', { name: 'Host a session' })).toHaveAttribute('href', '#/manage');

    const member = await browser.newPage();
    await installMocks(member, { events: homeEvents });
    await seedAuth(member, { role: 'member' });
    await member.goto('/');
    await expect(titles(member).first()).toBeVisible();
    await expect(member.getByRole('link', { name: 'Create event' })).toHaveCount(0);
    await member.close();
  });

  test('"Load more" fetches the next page and then disappears', async ({ page }) => {
    await installMocks(page, { events: homeEvents, pageSize: 3 });
    await page.goto('/');
    const loadMore = page.getByRole('button', { name: 'Load more' });
    await expect(titles(page)).toHaveCount(3);

    await loadMore.click();

    await expect(titles(page)).toHaveCount(6);
    await expect(page.locator('#sessions-list')).toContainText('Past Summit');
    await expect(loadMore).toBeHidden();
  });

  test('a failed request says so instead of claiming an empty calendar', async ({ page }) => {
    await installMocks(page, { events: homeEvents });
    await page.route('https://api.test.local/events', (route) => route.fulfill({ status: 500, json: {} }));
    await page.goto('/');
    await expect(page.locator('#sessions-note')).toContainText('didn’t load');
  });
});

test.describe('Home / section links', () => {
  test.beforeEach(async ({ page }) => {
    await installMocks(page, {
      pageSize: 10,
      events: [1, 2, 3, 4, 5, 6].map((n) => pastEvent('evt-' + n, 'Session ' + n, hoursAgo(n * 24))),
      byId: { [scheduledEvent.eventId]: { ...scheduledEvent, scheduledStart: hoursFromNow(48) } },
    });
  });

  test('nav links scroll within the page, repeatedly, without reloading it', async ({ page }) => {
    await page.goto('/');
    await expect(titles(page)).toHaveCount(6);
    await page.evaluate(() => { document.querySelector('.landing').dataset.kept = 'yes'; });
    const nav = page.getByRole('navigation');

    await nav.getByRole('link', { name: 'Sessions' }).click();
    await expect.poll(() => topOf(page, '#sessions')).toBe(await navHeight(page));

    // Same link again after scrolling away: the hash doesn't change.
    await page.evaluate(() => window.scrollTo(0, 0));
    await nav.getByRole('link', { name: 'Sessions' }).click();
    await expect.poll(() => topOf(page, '#sessions')).toBe(await navHeight(page));

    await page.evaluate(() => window.scrollTo(0, 0));
    await nav.getByRole('link', { name: 'AWS Virtual Meetups' }).click();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await expect(page.locator('.landing')).toHaveAttribute('data-kept', 'yes');
  });

  test('the nav stays pinned on desktop and scrolls away on phones', async ({ page }) => {
    await page.goto('/');
    await expect(titles(page)).toHaveCount(6);
    await page.evaluate(() => window.scrollTo(0, 900));
    await expect.poll(() => topOf(page, '.nav')).toBe(0);

    await page.setViewportSize({ width: 390, height: 800 });
    await page.evaluate(() => window.scrollTo(0, 900));
    await expect.poll(() => topOf(page, '.nav')).toBeLessThan(-100);
    await page.getByRole('link', { name: 'Sessions', exact: true }).evaluate((el) => el.click());
    await expect.poll(() => topOf(page, '#sessions')).toBe(0);
  });

  test('a section address opened directly lands on the section after the list loads', async ({ page }) => {
    await page.goto('/#/host');
    await expect(titles(page)).toHaveCount(6);
    await expect(page.locator('#host')).toBeInViewport();
  });

  test('section links work from another page, and opening a session starts at its top', async ({ page }) => {
    await page.goto('/#/events/' + scheduledEvent.eventId);
    await page.getByRole('navigation').getByRole('link', { name: 'Sessions' }).click();
    await expect(titles(page)).toHaveCount(6);
    await expect.poll(() => topOf(page, '#sessions')).toBe(await navHeight(page));

    await titles(page).last().getByRole('link').click();
    await expect(page.locator('.landing')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  });
});
