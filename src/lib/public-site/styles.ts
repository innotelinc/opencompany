/**
 * Stylesheet for the company's own public site.
 *
 * One file, no external assets and no trackers, so the published HTML can keep a
 * strict content-security policy. The default palette is the reviewed Innotel
 * Labs light page (#f7f6fb canvas, #191430 ink, #5f3fe6 brand) with the reference
 * dark mode (#141126 canvas, #baaaff brand). The colour switch and phone menu use
 * native inputs and :has(), so they work without JavaScript.
 */
export interface SitePalette {
  primaryColor: string;
  accentColor: string;
}

export function publicStylesheet(palette: SitePalette): string {
  return `:root {
  --primary: ${palette.primaryColor};
  --accent: ${palette.accentColor};
  --bg: #f7f6fb;
  --card: #ffffff;
  --ink: #191430;
  --soft: #4b4468;
  --line: #e4e0f0;
  --wash: #ece8ff;
  --brand: var(--primary);
}

* { box-sizing: border-box; }

body { margin: 0; }

#top {
  min-height: 100vh;
  font: 16px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  color: var(--ink);
  background: var(--bg);
  overflow-wrap: anywhere;
}

#top:has(.theme-toggle:checked) {
  --bg: #141126;
  --card: #211d37;
  --ink: #faf9ff;
  --soft: #cec8e3;
  --line: #393354;
  --wash: #30284e;
  --brand: var(--accent);
}

.skip { position: absolute; left: -9999px; }
.skip:focus {
  left: 16px;
  top: 16px;
  z-index: 30;
  background: var(--ink);
  color: var(--bg);
  padding: 8px 14px;
  border-radius: 10px;
}

header, footer, section {
  padding: 64px max(5%, calc((100% - 1130px) / 2));
  border-bottom: 1px solid var(--line);
}

header, nav, .logo, .buttons, footer {
  display: flex;
  align-items: center;
  gap: 18px;
  flex-wrap: wrap;
}

header, footer {
  justify-content: space-between;
  padding-block: 18px;
  background: var(--card);
}

a { color: inherit; text-decoration: none; }
a:hover { color: var(--brand); text-decoration: underline; }

nav, footer { font-size: 14px; font-weight: 600; }

.logo { gap: 11px; font-size: 19px; line-height: 1.25; font-weight: 800; }
.logo:hover { color: var(--ink); text-decoration: none; }

small {
  display: block;
  text-transform: uppercase;
  letter-spacing: .13em;
  font-size: 12px;
  font-weight: 750;
  color: var(--brand);
}
.logo small { font-size: 10px; color: var(--soft); }

.menu, .moon {
  font: inherit;
  color: inherit;
  background: none;
  border: 1px solid var(--line);
  cursor: pointer;
  border-radius: 24px;
  padding: 8px 12px;
}
.menu { display: none; }
.moon { display: inline-flex; align-items: center; justify-content: center; }
.moon svg { display: block; }

.nav-toggle, .theme-toggle {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: 0;
  opacity: 0;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.nav-toggle:focus-visible ~ .menu,
.theme-toggle:focus-visible ~ .moon {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}

a:focus-visible, button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible {
  outline: 2px solid var(--brand);
  outline-offset: 2px;
}

.cta {
  background: var(--primary);
  color: #ffffff !important;
  padding: 12px 20px;
  border-radius: 30px;
}
.cta:hover { text-decoration: none; filter: brightness(1.08); }

.hero, .grid, #contact {
  display: grid;
  gap: 20px;
  grid-template-columns: repeat(3, 1fr);
}
.hero, #contact {
  grid-template-columns: 1.65fr 1fr;
  align-items: center;
  gap: 6%;
  background: radial-gradient(ellipse at 85% 30%, var(--wash), transparent 65%);
  padding-block: 88px;
}

h1, h2, h3 {
  line-height: 1.08;
  letter-spacing: -.045em;
  margin: 14px 0 26px;
  font-weight: 800;
}
h1 { font-size: clamp(40px, 5.4vw, 72px); }
h2 { font-size: clamp(32px, 4vw, 48px); }
h3 { font-size: 23px; margin-bottom: 12px; }

em, .buttons, #contact a { font-style: normal; color: var(--brand); }
p, footer { color: var(--soft); }
.hero p { font-size: 19px; }
.buttons { margin-top: 30px; font-weight: 650; }

.box {
  display: block;
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 22px;
  padding: 26px;
  box-shadow: 0 12px 32px #19143006;
}

aside > * + *, dl div {
  display: block;
  border-top: 1px solid var(--line);
  padding: 17px 0;
  font-weight: 650;
}
aside small { margin-bottom: 18px; }
aside b, .grid b { float: right; color: var(--brand); }

#products { background: var(--wash); }
#products .grid, #approach .grid { grid-template-columns: 1fr 1fr; }
a.box:hover { border-color: var(--brand); text-decoration: none; }

dd { margin: 0; }
dt { font-size: 13px; color: var(--soft); }

.page-intro h1, .page-intro p { max-width: 760px; }
.page-intro p { font-size: 19px; }

.contact-form { display: grid; gap: 12px; }
.contact-form .field { display: grid; gap: 4px; }
.contact-form label { font-size: 13px; color: var(--soft); font-weight: 600; }
.contact-form input, .contact-form textarea {
  width: 100%;
  font: inherit;
  color: var(--ink);
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 10px 12px;
}
.contact-form textarea { min-height: 120px; resize: vertical; }
.contact-form button {
  justify-self: start;
  font: inherit;
  cursor: pointer;
  border: 1px solid var(--primary);
  background: var(--primary);
  color: #ffffff;
  border-radius: 30px;
  padding: 10px 18px;
  font-weight: 650;
}
.contact-form button:hover { filter: brightness(1.08); }
#contact-details dl { margin: 0; }

@media (max-width: 940px) {
  .menu { display: inline-flex; align-items: center; }
  header nav { display: none; width: 100%; }
  .nav-toggle:checked ~ nav { display: flex; flex-direction: column; align-items: flex-start; }
}

@media (max-width: 720px) {
  .hero, .grid, #products .grid, #approach .grid, #contact {
    grid-template-columns: 100%;
    gap: 20px;
  }
  section, .hero, #contact { padding-block: 42px; }
  .box { padding: 20px; }
  .buttons { font-size: 14px; }
}
`;
}
