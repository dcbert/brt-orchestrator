<script setup lang="ts">
import Mark from "./Mark.vue";

// Six places in the order of time. A way starts and ends where its first and its last square stand.
const ways = [
  { name: "A reviewer on the pull request", from: 1, stops: ["Agent", "Pull request", "Your tests", "Reviewer", "You"] },
  { name: "BRT, with the default settings", from: 0, stops: ["Your tests", "Agent", "Your tests", "Reviewer", "You", "Pull request"] },
];
const BRT = 1;
</script>

<template>
  <section class="reviewer">
    <div class="page">
      <div class="top">
        <h2>Why not just use an AI reviewer on my pull requests?</h2>
        <p>A reviewer looks for mistakes, and it can miss them. Half a cent up or down is a choice, and the answer has to come from you.</p>
      </div>
      <div class="ways">
        <div v-for="(way, n) in ways" :key="way.name" class="way">
          <h3>{{ way.name }}</h3>
          <ol :style="{ '--from': way.from }">
            <li v-for="(stop, i) in way.stops" :key="i" :style="{ '--i': i }" :class="{ human: stop === 'You', request: stop === 'Pull request' }"><i class="sq" aria-hidden="true"><Mark v-if="stop === 'You'" kind="need" /></i><span>{{ stop }}<small v-if="n === BRT && stop === 'Agent'">lists its choices</small></span></li>
          </ol>
        </div>
      </div>
      <p class="after">
        BRT has a reviewer too, and you can keep yours. BRT adds your tests before the change, and the agent’s own list of its choices, which can be incomplete. By default no pull request opens before you approve.
      </p>
    </div>
  </section>
</template>
