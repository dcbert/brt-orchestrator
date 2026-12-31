import { useData, withBase } from "vitepress";

// The pages of the docs that this page links to stand in the front matter of index.md, where docs.test.ts checks them.
export function useLinks() {
  const { frontmatter, theme } = useData();
  const repo: string = theme.value.socialLinks[0].link;
  const page = (text: string): string => {
    const action = frontmatter.value.hero?.actions.find((a: { text: string; link: string }) => a.text === text);
    if (action === undefined) throw new Error(`index.md has no action "${text}"`);
    return withBase(`${action.link}.html`);
  };
  return { repo, page };
}
