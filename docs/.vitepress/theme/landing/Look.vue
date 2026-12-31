<script setup lang="ts">
import Picture from "./Picture.vue";
import { goTo } from "./go.ts";

const sizes = [
  { at: "wide", size: "", width: 1880, height: 1120 },
  { at: "middle", size: "-tablet", width: 1360, height: 1160 },
  { at: "narrow", size: "-phone", width: 680, height: 1196 },
];
</script>

<template>
  <section id="look" class="look">
    <div class="evidence">
      <h2 class="caption" tabindex="-1">At the end of the run, BRT asks you.</h2>
      <div class="frame">
        <Picture
          name="cent-question"
          :themes="['light', 'dark']"
          :sizes="sizes"
          alt="The evaluation page of BRT for this run. It says: The agent decided this without you. Is it fine? Discounted totals are rounded to the nearest cent. Under it stand the buttons Accept and Change."
        />
        <i class="strip hit" aria-hidden="true"></i>
      </div>
      <!-- vp-raw: VitePress leaves the click on the link to this component. -->
      <p class="small vp-raw">The evaluation page of a recorded run. <a href="#you" @click.prevent="goTo('you')">Answer it yourself</a>, or see how the change got here.</p>
    </div>
  </section>
</template>
