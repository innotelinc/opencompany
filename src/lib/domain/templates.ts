/**
 * Brief templates. The owner picks a starting point; every field stays
 * editable before the brief goes to the CEO.
 */
export interface BriefTemplate {
  id: string;
  name: string;
  description: string;
  title: string;
  brief: string;
  requirements: string;
  budgetCents: number;
}

const STATIC_CONSTRAINTS =
  "Constraints: static files only; no analytics, trackers or external assets; the contact form must not claim a backend.";

export const BRIEF_TEMPLATES: BriefTemplate[] = [
  {
    id: "client-website",
    name: "Client website",
    description: "A small checked site with owner review before anything is published.",
    title: "Prepare a small website for a new client",
    brief:
      "Prepare a small website for this customer using the attached requirements. Keep it to three pages, run the checks, and bring me the deployment decision before anything is published.",
    requirements: [
      "Customer: New client",
      "Industry: professional services",
      "Sections: Home, About, Services, Contact",
      "Tone: calm, precise, human",
      "Contact email: hello@example.test",
      "Primary color: #1f3d34",
      "Accent color: #d8a24a",
      "Notes: Small business owners who want clear numbers and no surprises.",
      STATIC_CONSTRAINTS,
    ].join("\n"),
    budgetCents: 500,
  },
  {
    id: "company-site-refresh",
    name: "Company site refresh",
    description: "Improve the company's own public site; it serves only after checks pass.",
    title: "Update the company site with a clearer story and new proof",
    brief:
      "Review the company website, sharpen the message around what the company offers, keep the existing pages working, and run every check before handing it back.",
    requirements: [
      "Customer: OPENco.",
      "Industry: AI company operating system",
      "Sections: Home, About, Services, Contact",
      "Tone: calm, precise, human",
      "Contact email: hello@openco.innotel.tech",
      "Notes: Keep the site accessible, fast and static.",
      STATIC_CONSTRAINTS,
    ].join("\n"),
    budgetCents: 500,
  },
  {
    id: "operations-audit",
    name: "Operations audit",
    description: "Find what is slow, blocked or wasteful and write a short action plan.",
    title: "Audit current operations and write an action plan",
    brief:
      "Review active goals, projects, tasks and pending decisions. List the top risks, the waste you can see, and five concrete actions I can approve this week.",
    requirements: [
      "Audience: the owner",
      "Output: one concise report with findings and actions",
      "Tone: direct, factual, no filler",
      "Include: blocked work, delays, spending and open decisions",
    ].join("\n"),
    budgetCents: 300,
  },
  {
    id: "market-research",
    name: "Market research",
    description: "Map the market, competitors and the best opening for the company.",
    title: "Research the market for our next offer",
    brief:
      "Study the market and closest competitors. Summarize customer needs, gaps we can serve, a price range to test and a recommendation on what to build next.",
    requirements: [
      "Audience: the owner and the leadership team",
      "Output: a short brief with sources and clear assumptions",
      "Tone: neutral and evidence-led",
      "Include: three competitor examples, risks and a next step",
    ].join("\n"),
    budgetCents: 400,
  },
  {
    id: "support-playbook",
    name: "Customer support playbook",
    description: "Turn common customer questions into a clear, reusable answer guide.",
    title: "Write the customer support playbook",
    brief:
      "Write a support playbook for the team: the ten most likely customer questions, approved answers in plain language, when to escalate to me, and how to log issues.",
    requirements: [
      "Audience: AI employees handling customer replies",
      "Output: one playbook document",
      "Tone: helpful, short, no promises we cannot keep",
      "Include: escalation rules and reply templates",
    ].join("\n"),
    budgetCents: 250,
  },
  {
    id: "growth-report",
    name: "Growth report",
    description: "A plain monthly summary of progress, spend and next bets.",
    title: "Prepare the monthly growth report",
    brief:
      "Summarize what the company shipped, what customers saw, what it cost and what we should try next month. Keep it short enough to read on a phone.",
    requirements: [
      "Audience: the owner",
      "Output: a one-page report",
      "Tone: clear, honest, numbers first",
      "Include: wins, misses, spend and three next bets",
    ].join("\n"),
    budgetCents: 250,
  },
];

export function getBriefTemplate(id: string): BriefTemplate | undefined {
  return BRIEF_TEMPLATES.find((template) => template.id === id);
}
