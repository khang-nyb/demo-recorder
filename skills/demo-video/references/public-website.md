# Public / deployed websites

For a site given only by URL (marketing page, staging, a customer's app) — no repo, nothing to start.

## Before recording
- **Only record what you are allowed to**: the user's own site/staging, or public pages. Use test accounts the user gives you; never type real personal or patient data; don't submit forms that send emails/orders/payments on production unless the user explicitly wants that.
- Check the site loads headless: `demo_start {url, record:false}` + `demo_screenshot`. Some sites show cookie banners / consent dialogs — close them first (`demo_click` on "Accept"/"Chấp nhận"/"Đồng ý"; scope with `within` if a dialog), and bot-protected sites (Cloudflare challenge, captcha) may not load headless — report it instead of trying to bypass it.
- Logged-in areas: `demo_auth` with the given test account (SSO/OAuth pop-ups and 2FA usually can't be automated — ask the user for a staging account without them, or record only public parts).

## Website tour recipe (30–90 s)
1. `demo_start { name, url, width:1920, height:1080 }` (or 1440×900; 390×844 for a mobile tour).
2. `demo_caption` with the site/section purpose, `holdMs` 2500.
3. Per section: `demo_scroll {deltaY: 700}` (or `{target:{text:"Pricing"}}`), short caption, `demo_wait {ms: 2000}`.
4. One or two key interactions (open a menu, switch a tab, submit a search) — the "it works" moment.
5. `demo_finish { title: "<Site> — tour", subtitle: "<what it shows>", footer: "<url>" }` → `demo_frames` to verify.

## Gotchas
- Lazy-loaded images/animations: pause ~1 s after each scroll so they settle before the next caption.
- Sticky headers can hide the caption at the top → use `position:"bottom"` for these sites.
- Heavy sites: prefer 1440×900 — 1920×1080 raw video gets large; the MP4 is re-encoded (crf 23) anyway.
- Videos of third-party sites are for internal review; don't publish them without the owner's consent.
