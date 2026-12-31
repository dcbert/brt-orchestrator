<script setup lang="ts">
import { withBase } from "vitepress";
import { useLinks } from "./links.ts";
import Sign from "./Sign.vue";

const { repo, page } = useLinks();
</script>

<template>
  <footer class="end">
    <div class="page">
      <p class="last">A change you can answer for.</p>
      <Sign role="img" aria-label="The sign of BRT Orchestrator" />
      <ul class="links">
        <li><a :href="page('Documentation')">Documentation</a></li>
        <li><a :href="page('Compared with other tools')">Compared with other tools</a></li>
        <li><a :href="page('Security')">Security</a></li>
        <li><a :href="`${repo}/blob/main/LICENSE`">Licence</a></li>
        <li><a :href="withBase('/licenses/third-party.txt')">Licences of the parts by others</a></li>
        <li><a :href="repo">Source on GitHub</a></li>
      </ul>
      <div class="fine">
        <p>Copyright 2026 Davide Bert (@bertdev on X). Apache License 2.0.</p>
        <p>One person makes BRT. It is an independent project. Claude Code and the Claude Agent SDK are under Anthropic’s terms.</p>
        <p>This page sets no cookies and asks no other server.</p>
      </div>
    </div>
  </footer>
</template>
