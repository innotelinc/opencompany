import React, { type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { publicStylesheet } from "@/lib/public-site/styles";

/**
 * The company's public site: React components rendered to static files.
 *
 * The home page is the reviewed Innotel Labs React design: a light page with
 * the real mark, the reference navigation, linked products, complete contact
 * details and the colour-mode switch. It stays static — no client bundle, no
 * hydration, no external assets — so the site keeps a strict content-security
 * policy and works while the application behind it is busy.
 */
export interface PublicSiteFacts {
  customer: string;
  industry: string;
  contactEmail: string;
  primaryColor: string;
  accentColor: string;
  tone?: string;
  notes?: string;
}

const BRAND = "Innotel Labs";
const CONTACT_EMAIL = "hello@innotel.us";
const ADMISSIONS_EMAIL = "admissions@atheniq.institute";
const ATHENIQ_URL = "https://atheniq.institute/";
const CERULEAN_URL = "https://cerulean.innotel.us/";
const TELNO_URL = "https://telno.services/";
const ZEUS_URL = "https://zeus.innotel.us/";

type PageKey = "home" | "about" | "contact";

interface CardItem {
  name: string;
  description: string;
  href?: string;
}

const WORK_ITEMS: CardItem[] = [
  {
    name: "Applied AI",
    description: "We test how well AI retrieves evidence and answers questions.",
  },
  {
    name: "Learning platforms",
    description: "Students learn in live AI classrooms and earn verifiable credentials.",
  },
  {
    name: "Platform & operations",
    description: "We manage identity, storage and network services.",
  },
];

const PRODUCT_ITEMS: CardItem[] = [
  { name: "Telno", description: "Phone services for teams.", href: TELNO_URL },
  { name: "AthenIQ", description: "Online degrees and AI classrooms.", href: ATHENIQ_URL },
  { name: "Cerulean", description: "DNS and TLS management.", href: CERULEAN_URL },
  { name: "ONYX", description: "Storage, identity and edge operations." },
];

const APPROACH_ITEMS: CardItem[] = [
  {
    name: "Test against real work",
    description: "We compare model answers with known outcomes before release.",
  },
  {
    name: "Stay responsible",
    description: "We monitor services and document how to recover when something fails.",
  },
];

function LogoMark() {
  return (
    <svg width="44" viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <rect width="48" height="48" rx="12" fill="#191430" />
      <circle cx="24" cy="24" r="13" stroke="#5f3fe6" strokeWidth="2.4" />
      <circle cx="24" cy="24" r="5" fill="#5f3fe6" />
      <path
        d="M24 7v7M24 34v7M7 24h7M34 24h7"
        stroke="#5f3fe6"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

function sectionHref(page: PageKey, section: "work" | "products" | "approach") {
  return page === "home" ? `#${section}` : `index.html#${section}`;
}

function contactHref(page: PageKey) {
  return page === "about" ? "index.html#contact" : "#contact";
}

function SiteHeader({ page }: { page: PageKey }) {
  const home = page === "home";
  return (
    <header>
      <a className="logo" href={home ? "#top" : "index.html"}>
        <LogoMark />
        <span>
          {BRAND}
          <small>Applied intelligence</small>
        </span>
      </a>
      <input
        className="nav-toggle"
        type="checkbox"
        id="nav-toggle"
        aria-label="Open navigation menu"
      />
      <label className="menu" htmlFor="nav-toggle">
        Menu
      </label>
      <nav aria-label="Main navigation">
        <a href={sectionHref(page, "work")}>What we build</a>
        <a href={sectionHref(page, "products")}>Products</a>
        <a href={sectionHref(page, "approach")}>How we work</a>
        <a href={ATHENIQ_URL}>AthenIQ Institute</a>
        <a className="cta" href={contactHref(page)}>
          Talk to us
        </a>
        <input
          className="theme-toggle"
          type="checkbox"
          id="theme-toggle"
          role="switch"
          aria-label="Switch colour mode"
        />
        <label className="moon" htmlFor="theme-toggle" title="Switch colour mode">
          <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
            <path
              d="M21 14A9 9 0 0110 3a9 9 0 1011 11Z"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            />
          </svg>
        </label>
      </nav>
    </header>
  );
}

function SiteFooter({ page }: { page: PageKey }) {
  return (
    <footer>
      <span>
        © 2026 {BRAND}. All rights reserved.
        <br />
        Built in the open, run with care.
      </span>
      <nav aria-label="Footer navigation">
        <a href={sectionHref(page, "work")}>What we build</a>
        <a href={sectionHref(page, "products")}>Products</a>
        <a href={ATHENIQ_URL}>AthenIQ Institute</a>
        <a href={ZEUS_URL}>Zeus phone</a>
        <a href={`mailto:${CONTACT_EMAIL}`}>Contact</a>
      </nav>
    </footer>
  );
}

function Layout({
  facts,
  page,
  title,
  description,
  children,
}: {
  facts: PublicSiteFacts;
  page: PageKey;
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title}</title>
        <meta name="description" content={description} />
        <meta name="brand-customer" content={facts.customer} />
        <link
          rel="icon"
          href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 48 48'%3E%3Crect width='48' height='48' rx='12' fill='%23191430'/%3E%3Ccircle cx='24' cy='24' r='13' fill='none' stroke='%235f3fe6' stroke-width='2.4'/%3E%3Ccircle cx='24' cy='24' r='5' fill='%235f3fe6'/%3E%3Cpath d='M24 7v7M24 34v7M7 24h7M34 24h7' stroke='%235f3fe6' stroke-width='2.4' stroke-linecap='round'/%3E%3C/svg%3E"
        />
        <link rel="stylesheet" href="styles.css" />
      </head>
      <body>
        <a className="skip" href="#main">
          Skip to content
        </a>
        <div id="top" className="site">
          <SiteHeader page={page} />
          <main id="main">{children}</main>
          <SiteFooter page={page} />
        </div>
      </body>
    </html>
  );
}

function BoxCard({ name, description, href }: CardItem) {
  const body = (
    <>
      {href ? <b aria-hidden="true">↗</b> : null}
      <h3>{name}</h3>
      <p>{description}</p>
    </>
  );
  return href ? (
    <a className="box" href={href}>
      {body}
    </a>
  ) : (
    <article className="box">{body}</article>
  );
}

function ContactList() {
  return (
    <dl>
      <div>
        <dt>General</dt>
        <dd>
          <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
        </dd>
      </div>
      <div>
        <dt>AthenIQ admissions</dt>
        <dd>
          <a href={`mailto:${ADMISSIONS_EMAIL}`}>{ADMISSIONS_EMAIL}</a>
        </dd>
      </div>
      <div>
        <dt>Operations</dt>
        <dd>24/7 for operated services</dd>
      </div>
      <div>
        <dt>Where</dt>
        <dd>United States · remote-first</dd>
      </div>
    </dl>
  );
}

function Home({ facts }: { facts: PublicSiteFacts }) {
  return (
    <Layout
      facts={facts}
      page="home"
      title={`${BRAND} — Applied AI, built for the work that matters.`}
      description="Innotel Labs builds AI classrooms, tools for phone teams and the infrastructure that keeps them running."
    >
      <section className="hero">
        <div>
          <small>{BRAND}</small>
          <h1>
            Applied AI, built for the <em>work that matters.</em>
          </h1>
          <p>
            We build AI classrooms, tools for phone teams and the infrastructure that keeps them running.
          </p>
          <div className="buttons">
            <a className="cta" href="#products">
              See what we run →
            </a>
            <a href="#contact">Start a conversation</a>
          </div>
        </div>
        <aside className="box">
          <small>At a glance</small>
          <a href={ATHENIQ_URL}>
            <b aria-hidden="true">↗</b>AthenIQ · Learning
          </a>
          <span>ONYX · Storage</span>
          <a href={CERULEAN_URL}>
            <b aria-hidden="true">↗</b>Cerulean · DNS &amp; TLS
          </a>
        </aside>
      </section>

      <section id="work">
        <small>What we build</small>
        <h2>Three kinds of work, one standard.</h2>
        <div className="grid">
          {WORK_ITEMS.map((item) => (
            <BoxCard key={item.name} {...item} />
          ))}
        </div>
      </section>

      <section id="products">
        <small>Products</small>
        <h2>The systems we run.</h2>
        <div className="grid">
          {PRODUCT_ITEMS.map((item) => (
            <BoxCard key={item.name} {...item} />
          ))}
        </div>
      </section>

      <section id="approach">
        <small>How we work</small>
        <h2>From first test to daily operations.</h2>
        <div className="grid">
          {APPROACH_ITEMS.map((item) => (
            <BoxCard key={item.name} {...item} />
          ))}
        </div>
      </section>

      <section id="contact">
        <div>
          <small>Contact</small>
          <h2>Bring us the hard part.</h2>
          <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
        </div>
        <ContactList />
      </section>
    </Layout>
  );
}

function About({ facts }: { facts: PublicSiteFacts }) {
  return (
    <Layout
      facts={facts}
      page="about"
      title={`About — ${BRAND}`}
      description="How Innotel Labs tests AI against real work and operates the services behind its products."
    >
      <section className="page-intro">
        <small>About</small>
        <h1>Applied intelligence, built for real work.</h1>
        <p>
          Innotel Labs builds AI classrooms, tools for phone teams and the infrastructure that keeps them
          running.
        </p>
      </section>

      <section id="services">
        <small>Services</small>
        <h2>Three kinds of work, one standard.</h2>
        <div className="grid">
          {WORK_ITEMS.map((item) => (
            <BoxCard key={item.name} {...item} />
          ))}
        </div>
      </section>

      <section id="approach">
        <small>How we work</small>
        <h2>From first test to daily operations.</h2>
        <div className="grid">
          {APPROACH_ITEMS.map((item) => (
            <BoxCard key={item.name} {...item} />
          ))}
        </div>
      </section>
    </Layout>
  );
}

function Contact({ facts }: { facts: PublicSiteFacts }) {
  return (
    <Layout
      facts={facts}
      page="contact"
      title={`Contact — ${BRAND}`}
      description="Contact Innotel Labs about AI classrooms, phone services, DNS and TLS management, or storage and identity operations."
    >
      <section id="contact">
        <div>
          <small>Contact</small>
          <h1>Bring us the hard part.</h1>
          <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
        </div>
        <div className="box">
          <form
            className="contact-form"
            action={`mailto:${CONTACT_EMAIL}`}
            method="post"
            encType="text/plain"
          >
            <div className="field">
              <label htmlFor="contact-name">Your name</label>
              <input id="contact-name" name="name" type="text" autoComplete="name" required />
            </div>
            <div className="field">
              <label htmlFor="contact-email">Email</label>
              <input id="contact-email" name="email" type="email" autoComplete="email" required />
            </div>
            <div className="field">
              <label htmlFor="contact-message">What would you like to know?</label>
              <textarea id="contact-message" name="message" rows={6} required />
            </div>
            <button type="submit">Open in mail client</button>
          </form>
        </div>
      </section>

      <section id="contact-details">
        <small>Contact details</small>
        <h2>Talk to the right team.</h2>
        <ContactList />
      </section>
    </Layout>
  );
}

function document(page: ReactElement): string {
  return `<!doctype html>\n${renderToStaticMarkup(page)}\n`;
}

/** The deliverable the public site developer ships: five files, no dependencies. */
export function renderPublicSite(facts: PublicSiteFacts): Record<string, string> {
  return {
    "index.html": document(<Home facts={facts} />),
    "about.html": document(<About facts={facts} />),
    "contact.html": document(<Contact facts={facts} />),
    "styles.css": publicStylesheet(facts),
    "README.md": `# ${BRAND} public site

Maintained by the public site developer from the \`Public site brief\` knowledge document.
Served by the application at \`/site\` and checked on a recurring availability routine.

## Files

- \`index.html\` — Innotel Labs home page with work, products, approach and contact
- \`about.html\` — what we build and how we work
- \`contact.html\` — contact details and enquiry form (mail client, no backend)
- \`styles.css\` — one stylesheet, responsive, no external assets

## Source

The pages are React components in \`src/lib/public-site/site.tsx\`, rendered to static
HTML with \`renderToStaticMarkup\`. Nothing is hydrated in the browser, so the site
stays fast and keeps a strict content-security policy. The colour-mode switch and
phone menu use native form controls and CSS only.
`,
  };
}
