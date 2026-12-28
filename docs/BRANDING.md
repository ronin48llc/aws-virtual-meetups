# Branding & Customization Guide

This guide explains how to rebrand and customize the platform for a different community, organization, or use case.

---

## Quick Start

To rebrand the platform, you need to change values in **4 files**:

| File | What to change |
|------|---------------|
| `frontend/index.html` | Page title, meta description, nav brand name, footer line |
| `frontend/js/app.js` | Landing page copy |
| `frontend/css/styles.css` | Color scheme (CSS custom properties) |
| `cdk/lambda/email-sender/templates.js` | Email platform name, brand color, sender email |

---

## 1. Platform Name

### Current: "AWS Virtual Meetups"

| Location | File | Line/Section |
|----------|------|-------------|
| Browser tab title | `frontend/index.html` | `<title>` tag |
| Meta description | `frontend/index.html` | `<meta name="description">` |
| Nav bar brand | `frontend/index.html` | `.nav__brand` link |
| Contact link for hosts | `frontend/js/app.js` | `GITHUB_URL` |
| Email subject prefix | `cdk/lambda/email-sender/templates.js` | `PLATFORM_NAME` constant |
| Email header | `cdk/lambda/email-sender/templates.js` | `PLATFORM_NAME` in `wrapHtml()` |
| Email footer | `cdk/lambda/email-sender/templates.js` | `PLATFORM_NAME` in `textFooter()` |

### To change:

```javascript
// cdk/lambda/email-sender/templates.js
const PLATFORM_NAME = 'Your Community Meetups';
```

```html
<!-- frontend/index.html -->
<title>Your Community Meetups</title>
<meta name="description" content="Your Community Meetups — Live virtual events for your group">
<a href="#/" class="nav__brand">Your Community Meetups</a>
```

---

## 2. Color Scheme

### Current: AWS Orange (`#FF9900`) + Squid Ink (`#232F3E`)

Colors are used in two places:

### CSS (frontend/css/styles.css)

The stylesheet has two sets of CSS custom properties at the top. The nav, footer and landing page use the first; every other page uses the second:

```css
:root {
  /* Nav, footer, landing page */
  --ink: #1B2533;                  /* Text, dark buttons, footer */
  --page: #F3F5F8;                 /* Hero background */
  --accent: #FF9900;               /* Sign-up button, host section */

  /* Other pages */
  --color-primary: #FF9900;        /* Buttons, accents */
  --color-secondary: #232F3E;      /* Headings, outline buttons */
  --color-bg-dark: #161E2D;        /* Live session background */
}
```

Change these to your brand colors.

### JavaScript (live-session.js)

The live session uses hardcoded color constants:

```javascript
// frontend/js/live-session.js
const SQUID_INK = '#232F3E';   // Dark panel backgrounds
const DARK_BG = '#161E2D';     // Page background
const AWS_ORANGE = '#FF9900';  // Accent color (buttons, highlights)
```

Change these to match your CSS custom properties.

### Email Templates

```javascript
// cdk/lambda/email-sender/templates.js
const BRAND_COLOR = '#FF9900';  // Email header background color
```

---

## 3. Domain

### Current: `awsvirtualmeetups.com`

To use a different domain, update these locations:

| File | What to change |
|------|---------------|
| `cdk/lib/dns-stack.js` | Hosted zone ID (your Route53 zone) |
| `cdk/lib/frontend-stack.js` | `domainNames` array |
| `cdk/lib/api-stack.js` | Custom domain names (`api.yourdomain.com`, `ws.yourdomain.com`) |
| `cdk/lib/api-stack.js` | CORS `allowOrigins` |
| `cdk/lib/email-stack.js` | SES domain identity |
| `cdk/bin/app.js` | `domainNames` prop, `frontendUrl` |
| `frontend/index.html` | `window.API_BASE_URL`, `window.WS_BASE_URL` |

### Steps:

1. Register your domain in Route53 (or transfer DNS)
2. Update `dns-stack.js` with your hosted zone ID:
   ```javascript
   this.hostedZone = route53.HostedZone.fromHostedZoneAttributes(this, 'HostedZone', {
     hostedZoneId: 'YOUR_HOSTED_ZONE_ID',
     zoneName: 'yourdomain.com',
   });
   ```
3. Update all domain references in CDK stacks
4. Update `frontend/index.html`:
   ```javascript
   window.API_BASE_URL = 'https://api.yourdomain.com';
   window.WS_BASE_URL = 'wss://ws.yourdomain.com';
   ```
5. Deploy DnsStack first (wait for ACM certificate validation)
6. Deploy remaining stacks

---

## 4. Email Sender

### Current: `noreply@awsvirtualmeetups.com`

| File | What to change |
|------|---------------|
| `cdk/lib/email-stack.js` | `fromEmail` in `UserPoolEmail.withSES()` |
| `cdk/lib/auth-stack.js` | `fromEmail` in Cognito email config |
| `cdk/lambda/email-sender/templates.js` | `PLATFORM_EMAIL` constant |

```javascript
// cdk/lambda/email-sender/templates.js
const PLATFORM_EMAIL = 'support@yourdomain.com';
```

```javascript
// cdk/lib/auth-stack.js
email: cognito.UserPoolEmail.withSES({
  fromEmail: 'noreply@yourdomain.com',
  fromName: 'Your Community Meetups',
  sesRegion: 'us-east-1',
}),
```

---

## 5. Logo / Brand Icon

### Current: none, the nav bar shows the name in text

To add a logo, put an `<img>` or inline SVG inside the `.nav__brand` link in `frontend/index.html`.

---

## 6. Hero Section / Landing Page Copy

In `frontend/js/app.js`, the `HomePage()` function holds all of the landing page copy: the headline and lead, the quote in the video call illustration, and the "Bring your user group" section. The session list comes from `GET /events`; each row shows the opening sentences of the event's description.

---

## 7. Footer

### Current: "Home of the Amazon Connect User Group, Americas. Run by community volunteers, not by Amazon Web Services."

Edit the `<footer>` in `frontend/index.html`. If your site has AWS in its name, keep a line saying it isn't run by Amazon Web Services.

---

## 8. Cognito Configuration

### Current: Pool ID and Client ID hardcoded in index.html

```javascript
window.COGNITO_USER_POOL_ID = 'us-east-1_XXXXXXXX';
window.COGNITO_CLIENT_ID = 'XXXXXXXXXXXXXXXXXXXXXXXXXX';
```

These are deployment-specific. After deploying your own Auth stack, update these with the values from the stack outputs:

```bash
aws cloudformation describe-stacks --stack-name YourPrefix-Auth \
  --query "Stacks[0].Outputs"
```

---

## 9. CDK Stack Naming

### Current prefix: `VirtualMeetup-dev`

In `cdk/bin/app.js`:

```javascript
const envName = app.node.tryGetContext('env') || 'dev';
const prefix = `VirtualMeetup-${envName}`;
```

Change `VirtualMeetup` to your project name:

```javascript
const prefix = `YourProject-${envName}`;
```

**Note:** Changing the prefix after initial deployment will create NEW stacks (not update existing ones). Only change before first deployment.

---

## 10. Region

### Current: `us-east-1`

In `cdk/bin/app.js`:

```javascript
const env = {
  account: app.node.tryGetContext('account') || process.env.CDK_DEFAULT_ACCOUNT,
  region: app.node.tryGetContext('region') || process.env.CDK_DEFAULT_REGION || 'us-east-1',
};
```

**Important:** IVS Real-Time is only available in specific regions. Check [IVS Real-Time availability](https://docs.aws.amazon.com/ivs/latest/RealTimeUserGuide/getting-started.html) before changing.

Supported regions for IVS Real-Time (as of 2024):
- `us-east-1` (N. Virginia)
- `us-west-2` (Oregon)
- `eu-west-1` (Ireland)
- `ap-northeast-1` (Tokyo)
- `ap-south-1` (Mumbai)

---

## Checklist for Rebranding

- [ ] Update `PLATFORM_NAME` in email templates
- [ ] Update `BRAND_COLOR` in email templates
- [ ] Update `PLATFORM_EMAIL` in email templates
- [ ] Update CSS custom properties (colors)
- [ ] Update `SQUID_INK`, `DARK_BG`, `AWS_ORANGE` in live-session.js
- [ ] Update page title and meta description in index.html
- [ ] Update nav brand name and icon in index.html
- [ ] Update hero title and subtitle in app.js
- [ ] Update footer text in index.html
- [ ] Update domain references in CDK stacks
- [ ] Update CORS origins in api-stack.js
- [ ] Update Cognito email sender configuration
- [ ] Update CDK stack prefix
- [ ] Deploy and verify
