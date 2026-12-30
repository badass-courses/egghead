import { type JsonFields, stringField } from "./fields";

/** Where the code of a lesson, an article or a talk can be seen. */
export type CodeLinks = {
  /** The repository. */
  github: string | null;
  /** The code of just this one, mostly in a playground. */
  playground: string | null;
};

export const NO_CODE: CodeLinks = { github: null, playground: null };

/** An ordinary web address, or nothing. People typed these in, so a stored value can be anything. */
export function webAddress(value: string | null) {
  if (!value || !URL.canParse(value)) return null;
  const { href, password, protocol, username } = new URL(value);
  const web = protocol === "https:" || protocol === "http:";
  return web && !username && !password ? href : null;
}

function onGithub(address: string) {
  return `.${new URL(address).hostname}`.endsWith(".github.com");
}

export function codeLinksFromFields(fields: JsonFields): CodeLinks {
  const stored = webAddress(stringField(fields, "github"));
  const github = stored && onGithub(stored) ? stored : null;
  // The builder takes any address as "GitHub". The link must not call another site that.
  const playground = webAddress(stringField(fields, "codeUrl")) ?? (github ? null : stored);
  return { github, playground: playground === github ? null : playground };
}
