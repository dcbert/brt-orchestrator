<script setup lang="ts">
defineProps<{ file: string; patch: string[]; decided: number }>();
</script>

<template>
  <div class="diff" :style="{ '--n': decided }">
    <p class="file"><code>{{ file }}</code></p>
    <div class="code" tabindex="0" role="region" :aria-label="`The change in ${file}`">
      <pre><code><span v-for="(text, i) in patch" :key="i" :class="{ minus: text[0] === '-', comment: /^.\s*\/\//.test(text), hit: i === decided }" :data-t="i === decided ? text : undefined">{{ text }}{{ "\n" }}</span></code></pre>
    </div>
    <i class="strip hit" aria-hidden="true"></i>
  </div>
</template>
