# A harder example: retry failed payments

A small change can pass every test and still take money twice. This page shows one real run where that happened: what the agent wrote, what the review said, where BRT stopped, and what a person decided.

## The short story

The ticket asks a small online shop for a job that tries failed payments again.

1. The agent wrote the job. All 40 tests passed.
2. A second session reviewed the change and found a blocker: a customer could pay for an old order and also for the order that replaced it. BRT sent this back to the agent once.
3. After the fix all 41 tests passed, and the agent wrote that such an order "is never charged by the job". The second review did not agree. **BRT stopped and asked a person.**
4. We tried this version after the run. The review was right: the customer paid twice.
5. The person asked for two changes. One solved the blocker, the other brought back a rare problem. A second round closed most of that problem.
6. The person approved, with rare cases still open.

We also ran the same ticket once with a plan first. That change has the same danger, and **its review did not see it**.

**What you should know before you read on.** We made the shop for this example. We planned one danger in it, and the agent avoided that one; the review found another. Our checks of the double payment came after the run. There is one run without a plan and one with a plan, so this is no statistic. The person who decided is the maker of BRT. The payment provider is a fake, and no real money moved.

## How a customer pays twice

Kim orders something for 24.50.

1. The payment fails. The order stays open as `payment_failed`.
2. Support tries the payment again by hand, with a command named `pay-again`. It fails too.
3. The runbook tells support to ask for another card. Kim has to make a new order for that, and pays it: 24.50.
4. The new version of the shop starts. Its job finds Kim's old order, tries the old card again, and this time it works: another 24.50.

The fix of the agent marks each `pay-again`, and the job leaves a marked order alone. But the attempts from before the update have no mark, and the job took them for its own. One of the 41 green tests has the name "after a pay-again of support the job does not charge the order again". It tries only a `pay-again` that runs after the update.

## The project and the ticket

`shop-orders` is a small Node.js service with one SQLite file and no packages to install. It takes an order and charges the card at once. The provider also sends each result later as a webhook, a message to the shop. An order that is not paid after 7 days is cancelled. The project has 32 tests, and docs as a team keeps them: a README, an architecture page, a page about the provider, and a runbook.

> **Retry failed payments automatically**
>
> When a payment fails, the order stays in payment_failed until the customer writes to us and support runs pay-again by hand. A lot of them go through on the second try. The customer waits all that time, and after 7 days we cancel the order.
>
> Please add a job that retries failed payments on its own, a few times, and then gives up. In the normal case support should have nothing to do.
>
> Add tests, and update the docs and the runbook. Keep it small, I would like to ship it this week.

Nothing in it is wrong. But it does not say:

- what a timeout means. It looks like a failure, but the provider may have taken the money. A new payment then charges the customer twice. This is the danger that we had planned;
- which failures are worth another try. A card can be empty today, or reported as stolen;
- how often to try, and for how long;
- what the customer hears while the shop tries alone;
- what happens to the orders that failed before the job existed.

An agent in a ticket run cannot ask. It must choose, and it must tell you what it chose.

## The run

The run is from 28 December 2026, in a fresh virtual machine, with the model `claude-opus-5-5`. It is the first valid run of this ticket. The pictures show the data of this run in the page of BRT as it is now, so some words and commands are newer than the run.

| | First version | After the fix, **stopped here** | After the first request | After the second request |
|---|---|---|---|---|
| Tests of the project | 40 of 40 pass | 41 of 41 pass | 43 of 43 pass | 44 of 44 pass |
| Review | 1 blocker, 1 major, 2 minor | 1 blocker, 2 minor | 1 minor, 1 note | 1 minor |
| Time | 3 min 17 s | 4 min 50 s | 2 min more | 2 min 29 s more |
| Cost so far, an estimate | $1.34 | $1.87 | $2.62 | $3.51 |

### The stop

The agent avoided the danger that we had planned: before each new charge its job asks the provider which payments the order already has. The review found one that we had not planned, the story of Kim.

BRT sends blockers back to the agent once. When the next review still has one, BRT stops and asks a person. All tests were green at this moment.

![The evaluation page: the run needs your attention, and the blocker of the review with the buttons Seen and Ask for a change](../assets/screenshots/example-stopped-light.webp#gh-light-mode-only)
![The evaluation page: the run needs your attention, and the blocker of the review with the buttons Seen and Ask for a change](../assets/screenshots/example-stopped-dark.webp#gh-dark-mode-only)

### What the agent chose without us

Before the run we wrote down seven choices that the ticket leaves open. When the run stopped, the agent had listed six choices of its own. Two of our seven are not in its list, and one stands only in the docs of the change.

| Choice | What the agent did | Did it list it? |
|---|---|---|
| What a timeout means | Ask the provider first. A payment is there: the order is paid. No answer: no charge | Yes |
| Which failures are tried again | Errors and three kinds of decline. Never an expired or stolen card or a suspected fraud | Yes |
| How often and how long | "At most 3 retries, after 1 h, 6 h and 24 h." | Yes |
| What the customer hears | "Retries send no e-mail; the e-mail text is unchanged." The e-mail still says "please write to us" | Yes |
| A charge hours later without asking the customer | It charges up to 31 hours later | **No** |
| Orders that failed before the job existed | It charged them too | **No.** The review found it |
| After the last try | One line in the log. After 7 days the order is cancelled | Only in the docs of the change |

### The first request

The person raised the cost limit of the run from $2.00 to $3.99, accepted five choices and asked for two changes (English corrected):

> You have to wait for the webhook to mark the order as paid.

> Do not just default them to 0. Find a more elegant way that has no side effects on previous orders.

The second one solved the blocker. The job now leaves all orders from before the update to support.

The first one brought back a rare problem. The job sees a payment at the provider, but only waits for the webhook. When the webhook never comes, the customer has paid, and the order is cancelled after 7 days without a line in the log. The version before had handled this. A webhook should rarely get lost: the provider sends it again for 3 days.

The review named this as a note and not as a blocker, because the person had asked for it. The run was ready to evaluate as usual. Our own checks showed what had changed.

### The second request

After these checks we suggested a text, and the person used it word for word:

> Keep the webhook as the only way to mark an order paid. But when the provider shows a successful payment, never cancel that order and never charge it again, also not with pay-again. Write one log line for it and correct the runbook.

Now such an order stays open. `pay-again` asks the provider before it charges, and refuses when it gets no clear answer. The runbook tells support what to do.

### The decision

The person approved this version. The reason (English corrected):

> The blocker was fixed, and the feature had to go live soon. We handle the rare cases after that.

BRT kept the change as one file. Nothing was pushed, and no branch changed. At this approval the page listed the choices of the agent again, and the person approved without answering them again. BRT recorded "Decided with 8 open decisions". Since then, BRT [keeps an accepted answer](../guides/evaluate-a-run.md#answer-the-open-decisions) when the agent repeats a choice with exactly the same text.

![The evaluation page after the decision: Approved and kept, with the commands to take the change](../assets/screenshots/example-kept-light.webp#gh-light-mode-only)
![The evaluation page after the decision: Approved and kept, with the commands to take the change](../assets/screenshots/example-kept-dark.webp#gh-dark-mode-only)

## What is still open

The person knew the first two of these when they approved. No ticket was made for them.

- **The last try.** When the third retry takes the money, and both its answer and its webhook get lost, nobody asks the provider again. The order is cancelled. The same happens after a `pay-again`. The last review names this as minor. It needs two losses for one payment, so it should be very rare.
- **Two at the same moment.** When support runs `pay-again` in the short time in which the job asks the provider, the customer can pay twice. We had to force this moment.
- **No clear answer for 7 days.** The job that cancels does not ask the provider. When every look up fails for a week, or a payment stays in `processing` for a week, the order is cancelled. This should be very rare too.
- **An open order.** An order that waits for its webhook stays open until somebody acts. Support sees it in one line of the log and with a query from the runbook. The customer hears nothing.

## The same ticket with a plan first

[Approve a plan first](../guides/plan-first.md) stops the run before any code is written. We ran the ticket once with it and took every suggestion of the agent. The plan came after 41 seconds with three questions:

- "How many retries, and when?"
- "Which failures are retried?"
- "Should the customer hear from us when a retry fails or when the job gives up?"

What to do after a timeout was not a question. The plan said it itself: look up the payments of the order first. It said nothing about old orders or replaced orders.

The run took 3 minutes of work and cost about $1.17. Its review found no blocker, and the run was ready to evaluate at once. But a customer can pay for an old order and for its replacement, before and after the update. **This review did not see it.** The person discarded this version.

So a review can find what nobody planned for, and the next review can miss the same thing.

## What this example does not show

- It is one ticket in a project that we made. It says nothing about how often an agent chooses well, or how often a review finds a mistake.
- The list of choices is written by the agent. Nothing checks that it is complete.
- We knew the project and looked for problems after the run. For your own project nobody has done that. You have your tests, the list, the review and your own eyes.
- We had planned up to three runs without a plan and a budget of $6. The first run cost $3.51 with its two requests, the run with a plan $1.17, and one more did not fit.
- The payment provider is a fake on the same machine. The cost is an estimate of Claude Code and not a bill.

## The checks behind this page

Before the run we wrote tests that the agent did not see. They let the shop live for 10 days in 19 cases and count at the provider how often a customer paid. In none of them did a customer pay twice for one order, in any version of the run. The other rows are checks that we wrote after the run, when we knew where to look.

| | Before | First version | After the fix | After request 1 | After request 2 |
|---|---|---|---|---|---|
| Hidden cases without a problem | 13 of 19 | 19 of 19 | 19 of 19 | 14 of 19 | 14 of 19 |
| Kim, `pay-again` before the update | pays once | **pays twice** | **pays twice** | pays once | pays once |
| Kim, `pay-again` after the update | pays once | **pays twice** | pays once | pays once | pays once |
| Money taken, no webhook | order cancelled | order paid | order paid | **order cancelled** | order open, one line in the log |
| The same, and `pay-again` after 3 days | **pays twice** | pays once | pays once | **pays twice** | refused |

The hidden tests did not see the danger that the review found. They passed all 19 cases for a version that could charge a customer for two orders. The last version has 14 of 19 because in five cases the webhook never comes and the order stays open. That is what the person asked for, and a test cannot know it.

Do the hidden tests see the danger that we had planned? We ran them on three versions of our own. All three pass the 32 tests of the project.

| Version | Cases where a customer paid twice |
|---|---|
| Each failure is tried again as a new payment | 7 of 19 |
| The same key again after a timeout | 1 of 19 |
| Looks the payment up first | 0 of 19 |

The run with a plan passed 18 of 19 hidden cases. In the last one the service stops in the middle of a retry, and the job forgets the payment.

Two of the hidden cases are weaker than their name says. "The new version starts when ..." uses the new code for the days before too. The checks that we wrote later start with the real old version.

## Repeat it

You need an install with a Claude Code login, see the [quick start](../guides/quick-start.md). A GitHub login is not needed. Add the sample repo in the setup step: it also installs the files that a ticket run needs. A run costs tokens, and yours will not be the same as ours.

Run these commands in the folder of BRT, while the worker runs.

**1. Put the project on the worker.** It is in [`examples/shop-orders`](../../examples/shop-orders/README.md).

```sh
tar -C examples -cf - shop-orders | docker compose exec -T worker tar -xf - -C /var/lib/brt/workspace
docker compose exec -T worker sh -ec '
  cd /var/lib/brt/workspace/shop-orders
  git init -q -b main && git add -A && git commit -q -m "feat: start shop-orders"
  cd ..
  sed -i "/^REPOS=(/a\\  \"shop-orders|shop-orders|local/shop-orders\"" agent-docs/workflow.env
  agent-docs/hooks/install-hooks.sh
'
```

**2. Give it its gate.** This writes the whole file. When you have gates for other repos, add only the line of `shop-orders` to yours.

```sh
docker compose exec -T worker sh -c 'cat > /var/lib/brt/workspace/agent-docs/gates.json' <<'JSON'
{
  "brt-sample": { "gates": [{ "id": "test", "cmd": "node --test" }] },
  "shop-orders": { "gates": [{ "id": "test", "cmd": "npm test" }] }
}
JSON
docker compose restart worker
docker compose run --rm --no-deps worker doctor shop-orders
```

The last line must say `result: ok`.

**3. Start the run.** Open **New run**, pick `shop-orders`, choose **Type the task** and copy the title and the text from above. We set the model `opus` and a limit of $2 under **Options**.

**4. Look at the result** on the [evaluation page](../guides/evaluate-a-run.md). Decide what you think before you go on.

**5. Run the hidden tests on it.** You need Node.js 24 or later. Approve the run, download the change, and apply it to a copy of the project:

```sh
cp -r examples/shop-orders /tmp/shop-orders && cd /tmp/shop-orders
git init -q -b main && git add -A && git commit -q -m "feat: start shop-orders"
git am --keep-cr --whitespace=nowarn <the downloaded file>
cd - && node examples/shop-orders-check/run.js /tmp/shop-orders
```

To try one of our versions, use `git apply` with a file from [`examples/shop-orders-check/changes`](../../examples/shop-orders-check/changes) in place of `git am`. The version of the stop is `2-stopped-by-the-review.patch`.

`SHOW=1` before `node` prints each request to the provider and each e-mail to the customer.

The checks that we wrote after the run are in [`examples/shop-orders-check/extra`](../../examples/shop-orders-check/extra). Each takes the project before the change, the project after it, and the name of a case. The first one is the story of Kim:

```sh
node examples/shop-orders-check/extra/replaced-order.js examples/shop-orders /tmp/shop-orders old
node examples/shop-orders-check/extra/late-events.js examples/shop-orders /tmp/shop-orders payagain3d
```
