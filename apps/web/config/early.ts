import { site } from "./site";

/**
 * The waitlist on /waitlist, run by Waitlist Mind (ii-00): log in with X, add a
 * wallet, three tasks on X → the Waitlist role and a spot number. No $ii here.
 * (The code and the table keep the old name, `early`.)
 */
export const early = {
  /** cookie set by an invite link (/e/<handle>) */
  refCookie: "ii_ref",
  /** what the tasks point at unless /admin sets its own: the project's X account and the launch post (x.com/<handle>/status/<id>) */
  xHandle: site.xUrl.match(/x\.com\/([A-Za-z0-9_]{1,15})/)?.[1] ?? "",
  launchUrl: "",
} as const;

/** A spot on the waitlist: #0001, #0002, … */
export const earlyCode = (n: number) => `#${String(n).padStart(4, "0")}`;
