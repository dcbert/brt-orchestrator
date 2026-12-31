<script setup lang="ts">
import { useLinks } from "./links.ts";
import Sign from "./Sign.vue";

const { page } = useLinks();
</script>

<template>
  <div class="bar">
    <div class="page">
      <Sign aria-hidden="true" /><span>BRT Orchestrator</span>
      <a class="btn main" :href="page('Quick start')">Quick start</a>
    </div>
  </div>
</template>
