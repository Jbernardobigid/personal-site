# Instagram pipeline: runbook

How the Instagram pipeline works, how to run it, how to stop it and how to read what it reports. Setup of the accounts and tokens is in [setup-meta-and-notion.md](setup-meta-and-notion.md).

The idea behind it: Jorge's own videos do better than anything the pipeline renders, so the pipeline plans, prepares, checks, measures and reports. He films and approves.

## What runs, and when

Everything runs on the VPS, started by n8n (times are São Paulo). n8n only starts scripts. The logic is in this repo, and each run does `git pull` first.

| n8n workflow | When | Scripts | What it does |
|---|---|---|---|
| Instagram: weekly plan and Reel kits | Sunday 18:00 | `ig-plan.mjs`, `ig-kits.mjs`, `ig-kits-email.mjs` | Plans 4 weeks (3 Reels and 2 photo posts a week), writes 3 Reel kits as Draft cards, then emails Jorge a link to each |
| Instagram — Cycling photo day | Monday and Thursday 10:10 | `pick-photo-topic.mjs`, `photo-day.mjs` | Builds the planned photo post, checks its facts, queues it as a Draft card |
| Instagram — Publish approved | every 15 min | `publish-approved.mjs` | Publishes one card marked "Approved For Publishing" |
| Instagram: collect results, alert, sync Notion | every 4 hours, at :20 | `ig-collect.mjs`, `ig-outlier.mjs`, `ig-sync-notion.mjs`, `ig-label-suggest.mjs` | Saves results, warns about a post that is taking off, keeps Notion complete, suggests labels |
| Instagram: weekly review email | Monday 08:25 | `ig-review.mjs` | The weekly email |
| Instagram — Weekly insights | Monday 08:07 | `ig-insights.mjs` | The older digest. Also fills the IG Metrics database |
| Instagram — Comment reply | on each comment | `reply-to-comments.mjs` | Answers the keyword comment |
| Instagram — Token refresh | every 30 days | `refresh-ig-token.mjs` | Renews the Instagram token |
| Pipeline: failure alert | when one of these fails | `pipeline-alert.mjs` | One email per distinct failure per day |

"Build carousel" and "Cycling Reel" are switched off on purpose. The second one needs the voice clone, which is no longer available.

## How a post gets out

1. **Plan.** `ig-plan.mjs` picks ideas from `cycling-topics-bank.json`. Over 4 weeks it aims for 10 posts for new people (Discovery), 6 that show what Jorge knows (Authority) and 4 that lead somewhere (Conversion). No subject or person repeats within 90 days. The result is `plan.json` and the Notion page "Plano de 4 semanas".
2. **Build.** Photo posts are written, checked by a second Claude pass against real sources, corrected at most twice, and rendered. A post with a claim nobody can source fails and does not reach Notion.
3. **Reels.** A kit is a card with 3 openings, the on-screen text, a shot list, the caption and the first comment. Jorge films and posts from his phone. The sync finds the post by its caption and turns the kit card into the card of that post. Kits are never approved in Notion.
4. **Approval.** Jorge moves a card to "Approved For Publishing". Nothing is published any other way.
5. **Checks.** Right before publishing, `ig-checks.mjs` refuses a card with missing labels, leftover template text, an unsourced factual claim, a subject used in the last 90 days or the same hashtags as the previous post. From 2027-01-05 it also refuses a photo post made by the pipeline with nothing real in it (see [What is real in a post](#what-is-real-in-a-post)). The card goes to "Needs Edit" with the reasons in Notes.
6. **Results.** Every post, whoever made it, is measured at the same ages: 1, 3, 7 and 28 days.

To repeat a subject on purpose, fill "Whats New" on the card with what is different this time.

## What is real in a post

From 2027-01-05 (`ig-extras.mjs`), to learn why Jorge's own posts do better.

**Real Elements** on a card says what the post shows: Face, Voice, Real photo or video, Named person or group, Named event or place, Humor, or None.

- Blank means nobody said. It never means "no". Once something is ticked, what is not ticked is a no.
- The pipeline fills it for photo posts, and for kits from what the kit plans to show. Jorge corrects a kit that came out different, and ticks it on the posts he makes without a kit. The weekly review lists the ones still blank.
- The review compares reach with and without each element, only among Jorge's own posts and never mixing Reels with static posts. Under 5 posts on either side it shows the counts and no result.
- The publisher refuses a pipeline photo post that has no face, voice, real photo, named person or named place. If the field is blank it goes by Asset Source and People. Jorge's posts, kits and Reels are never refused for this.

**Alert Actions** goes on the card of a post that took off: Comment pinned, Newsletter mentioned, or Skipped. Instagram does not tell the pipeline about these two, so only Jorge can. Stories and new posts in the 48 hours after the alert are counted by themselves.

## Stopping things

| To stop | Do this |
|---|---|
| All publishing | Deactivate "Instagram — Publish approved" in n8n. Approved cards wait |
| One post | Move its card out of "Approved For Publishing" |
| New photo posts | Deactivate "Instagram — Cycling photo day" |
| New plans and kits | Deactivate "Instagram: weekly plan and Reel kits" |
| Everything | Deactivate every workflow in the table above, except the failure alert and the token refresh. Without the refresh the token expires |
| Only what started on 2027-01-05 | Set `IG_EXTRAS=off` in the VPS `.env`. The Notion columns stay and are ignored |
| Only the refusals | Set `IG_CHECKS=warn` in the VPS `.env`. The publisher then logs what it would have refused |

Results that were not collected at the time cannot be collected later: Instagram has no history per post. Think twice before pausing the collector.

## Running something by hand

On the VPS, in `/home/ubuntu/personal-site`. The jobs below accept `--dry-run`, which writes nothing.

```bash
node ig-plan.mjs --dry-run
node ig-kits.mjs --dry-run --idea humor-38     # calls Claude, prints the kit
node ig-kits-email.mjs --dry-run               # the "kits are ready" email
node ig-collect.mjs --dry-run
node ig-sync-notion.mjs --dry-run
node ig-review.mjs --dry-run --html /tmp/review.html
IG_EXTRAS=on node ig-review.mjs --dry-run      # with the sections that start on 2027-01-05
node ig-outlier.mjs --replay <media id>        # judge an old post as if it were new
node publish-approved.mjs --dry-run
```

- All of them can be run twice. A second run finds the work done.
- Use `generate-carousel.mjs ... --dry-run` to preview a post. `photo-day.mjs --dry-run` leaves a real carousel folder behind, and the next queue run would send it to Notion.
- If the Sunday run failed, run `node ig-plan.mjs`, `node ig-kits.mjs` and `node ig-kits-email.mjs`. From Tuesday on, the last two need `--week <any day of that week>`. The email only goes out when there is a kit it has not announced yet.

## Where the data is

`/home/ubuntu/ig-data/` on the VPS, outside the repo because the repo is public. `IG_DATA_DIR` changes the place.

| File | Content |
|---|---|
| `ig-metrics.db` | SQLite: posts, results by age, account days, Stories, costs, runs |
| `backups/` | Daily copies of the database, made by the collector |
| `plan.json`, `plan-page.json` | The plan, and what was last written to its Notion page |
| `outlier-alerts.json`, `ig-review-state.json`, `hashtag-history.json`, `kits-email.json`, `alerts.json` | What was already sent or used |
| `webhook-signatures.json` | How many comment webhooks had a valid signature |

`cycling-topics-used.json`, in the repo folder on the VPS but not in git, records which ideas were used and when. The picker, the kits and the planner depend on it.

## Settings

All optional, in the VPS `.env`.

| Name | Default | Meaning |
|---|---|---|
| `IG_CHECKS` | `block` | `warn` only logs |
| `IG_EXTRAS` | on from 2027-01-05 | `on` or `off` to ignore the date. Covers Real Elements, Alert Actions and the review sections that read them, signups and kits |
| `IG_MIN_GAP_HOURS` | `3` | Hours between two published posts |
| `IG_WEEKLY_COST_CAP_USD` | `5` | Above it, the review says so in the subject |
| `IG_OUTLIER_FACTOR`, `IG_OUTLIER_UPDATE_FACTOR` | `5`, `15` | How many times the usual views trigger the alert and its one update |
| `IG_ALERT_TO`, `IG_REVIEW_TO` | the failure alert address | Who gets the emails |
| `NOTION_IG_PLAN_PAGE_ID` | none | The page that shows the plan. Without it only `plan.json` is written |
| `IG_WEBHOOK_ENFORCE_SIGNATURE` | off | `1` refuses comment webhooks without a valid signature |

## Reading the weekly review

- **O que fazer**: up to three actions. Claude writes them from the table below them, and every number it uses is checked against that table before the email goes out.
- **Posts que completaram 7 dias**: all compared at the same age. A post from yesterday is not in it yet.
- **Alcance típico**: the median, the post in the middle. One viral post does not move it.
- **Números da vida inteira**: posts from before collection began (2026-12-28) only have a running total. They give context and are never mixed with 7-day numbers.
- **Kits de Reel**: how many of the week's kits were posted. A kit counts once its card has the post's id.
- **Newsletter**: people who clicked the confirmation email that week, by the link they came from. The bio link and the Stories link are tagged (`utm_medium=bio` and `utm_medium=stories`, see `newsletter-sources.mjs`). "Origem desconhecida" is a visit without a tag, or a signup whose labels were lost. Captions and comments cannot be counted, because links there are not clickable. People from before confirmation existed (2026-12-29) are shown apart and never added.
- **Posts em alta**: each alert, what was done in 48 hours, and its 7-day result. It is listed in the week of the alert and again when the post completes 7 days.
- **O que aparece nos seus posts**: see above. Exploratory until the end of February 2027. It shows what goes together, not what causes what.
- **n/d** means Instagram did not say. It is not zero.
- **pouco** means fewer than 5 posts. Nothing can be concluded from that.
- **Tier** on a card: Top is at least twice the median of the 20 posts before it with the same format and the same author, Low is half or less. It stays empty until there are 8 to compare with.

Expect 7-day numbers to become useful around the end of February 2027, when there are 8 weeks of them.

## What it costs

Each Claude and image call is logged with its price, taken from the providers' own pages. The tables are at the top of `ig-cost-log.mjs`. A model without a price is logged with its tokens and shown as unknown, never as zero.

Measured on 2026-12-28: a photo post costs US$ 0.16 to 0.19. Suggesting labels for 271 cards cost US$ 0.02. The planner, collector and Notion sync are free. Tavily searches are not logged; they stay inside its free monthly credits.

## When something goes wrong

| What you see | What it means | What to do |
|---|---|---|
| Card in "Needs Edit" | The publisher refused it or Instagram did | Read Notes, fix, approve again |
| "Nada real neste post" in Notes | A pipeline photo post without a real photo, person or place | Tick what it really shows in Real Elements, or swap the image, and approve again |
| Card stays in "Produced" | Publishing started and there is no clear answer yet | Wait. The publisher checks the profile before it tries again, because a missed post can be fixed and a double one cannot |
| "post ... has 2 cards" | Two cards carry the same Instagram post | Keep one and archive the other |
| A kit was posted but its card is still Draft | The caption changed too much to recognise, or the post is under 2 hours old | After a few hours, put the media id in "IG Media ID" by hand |
| No photo post on Monday or Thursday | A claim had no source, or Claude failed | The alert email says which. Run it again, or leave it for the next day |
| n8n shows success but nothing happened | The SSH node calls every finished command a success | Every workflow has a "Check it succeeded" step for this. A new workflow needs one too |

## Changing the code

- `npm test` runs every `test-*.mjs` in a few seconds, without network.
- Every Claude prompt that writes copy starts with `promptDateBlock()`.
- The repo is public. No account numbers, addresses or tokens in code, tests, docs or commit messages.
- `claude-models.mjs`, `ig-cost-log.mjs`, `generate-image.mjs` and `research.mjs` are shared with the blog, the newsletter and LinkedIn.
