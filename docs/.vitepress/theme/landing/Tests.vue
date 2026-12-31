<script setup lang="ts">
import type { RecordedRun } from "./run.ts";

defineProps<{ tests: RecordedRun["tests"] }>();
</script>

<template>
  <table class="tests">
    <thead>
      <tr><th scope="col">Test</th><th scope="col">Before</th><th scope="col">After</th></tr>
    </thead>
    <tbody>
      <tr v-for="t in tests" :key="t.name" :class="{ half: t.decided }">
        <td :class="{ hit: t.decided }" :data-t="t.decided ? t.name : undefined">{{ t.name }}<i v-if="t.decided" class="strip hit" aria-hidden="true"></i></td>
        <td :class="{ hit: t.decided }" :data-t="t.decided ? t.before : undefined">{{ t.before }}</td>
        <td :class="{ hit: t.decided }" :data-t="t.decided ? t.after : undefined">{{ t.after }}</td>
      </tr>
    </tbody>
  </table>
</template>
