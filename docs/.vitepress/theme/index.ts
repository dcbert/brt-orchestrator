import { defineAsyncComponent, h, nextTick } from "vue";
import type { Theme } from "vitepress";
// Without the Inter files of the default theme: custom.css brings the fonts of the app.
import DefaultTheme from "vitepress/theme-without-fonts";
import DocsLink from "./landing/DocsLink.vue";
import Mermaid from "./Mermaid.vue";
import "./custom.css";
import "./landing/landing.css";

export default {
  extends: DefaultTheme,
  Layout: () => h(DefaultTheme.Layout, null, { "nav-bar-content-before": () => h(DocsLink) }),
  enhanceApp({ app, router }) {
    app.component("Mermaid", Mermaid);
    // `layout: landing` of index.md.
    app.component("landing", defineAsyncComponent(() => import("./landing/Landing.vue")));
    if (import.meta.env.SSR) return;
    // When the script starts, VitePress goes to the top of the page. The start page can be read before that, and after
    // a reload the browser brings the visitor back to their place. So the first jump does not happen there.
    const { scrollTo } = window;
    router.onAfterPageLoad = () => {
      if (location.hash === "" && document.querySelector(".landing")) window.scrollTo = () => {};
    };
    router.onAfterRouteChange = async () => {
      await nextTick();
      window.scrollTo = scrollTo;
      router.onAfterPageLoad = undefined;
      router.onAfterRouteChange = undefined;
    };
  },
} satisfies Theme;
