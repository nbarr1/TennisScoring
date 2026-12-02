# Demo league

The demo league is a sandbox division with two sign-in accounts and a season of sample data, for testing and guided tours. `scripts/seed-demo-league.mjs` creates it, resets it to its starting state, and removes it.

## What it creates

The script writes the following records, all under the division id `demo-league`:

- **Two accounts** with verified email addresses:
  - `demo-leader@example.com`, "Dana Leader (demo)", the division leader.
  - `demo-player@example.com`, "Pat Player (demo)", a player.
- **Four placeholder players** with no sign-in: Alex Rivera, Blair Chen, Casey Morgan, and Devon Patel, each marked "(demo)".
- **Division "Demo League (sandbox)"** for the current season, with one level, Intermediate Singles, and all six players on its roster.
- **Fourteen matches**:
  - Nine confirmed results, so the standings have a full table.
  - One confirmed result that Blair has appealed. Dana didn't play in it, so Dana can decide the appeal from the match page.
  - One disputed result (Casey and Pat), waiting under Results to settle.
  - One result Pat reported against Dana, waiting for Dana to confirm or dispute. It confirms itself 48 hours after a reset.
  - One scheduled match between Dana and Pat, in three days, to start and score live.
  - One proposal from Pat to Dana, in six days, to accept or decline.
  - One scheduled match between two placeholders.
- **A division chat** with four messages, and one reported message waiting in Admin, Tools, Reported messages.

The `example.com` domain is reserved for examples, so no mail sent to these addresses reaches anyone. Set `DEMO_EMAIL_DOMAIN` to use another domain.

## How it stays apart from real data

Standings, rosters, chat, and the admin page are all scoped to one division, and real players are never added to the demo division. The two demo accounts are an ordinary division leader and player, never an admin, so they can manage only the demo division. The division document carries `isDemo: true` as a marker.

A reset or removal deletes only documents that belong to the demo division: its matches, head-to-head records, chat, reports, invites, and division subcollections, the fixed `demo-*` users, and unregistered placeholders added to the demo division during a tour. It also deletes direct conversations whose every participant is a demo account. A registered account that joined the demo division with its invite code is left alone and listed in the output.

## Running it

Run the script from the repository root. Writing to a real project needs the Admin SDK variables the backfill scripts use (`FIREBASE_ADMIN_PROJECT_ID`, `FIREBASE_ADMIN_CLIENT_EMAIL`, and `FIREBASE_ADMIN_PRIVATE_KEY`) and `--confirm-project` set to that project id. Without `--write`, the script is a dry run that prints what it would do.

```bash
pnpm demo:seed                                                  # dry run
pnpm demo:seed --write --confirm-project=<project id>           # create the demo league
pnpm demo:seed --write --reset --confirm-project=<project id>   # put it back to its starting state
pnpm demo:seed --write --rotate-passwords --confirm-project=<project id>
pnpm demo:seed --write --remove --confirm-project=<project id>  # delete it and both accounts
```

Passwords are generated when an account is created or rotated, and printed once. They are never written to the repository or to a file. To choose a password, set `DEMO_LEADER_PASSWORD` or `DEMO_PLAYER_PASSWORD`. A later run without `--rotate-passwords` keeps the existing passwords.

To try it against the emulators, start them with `cd firebase && pnpm serve`, then run the script with `FIRESTORE_EMULATOR_HOST=127.0.0.1:8080` and `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099` set. No confirmation is needed there.

The script seeds the season that is current on the day it runs (`currentSeasonForDate()`). After the season changes, run a reset to move the demo league into the new season.

## Keeping the accounts safe

Anyone with a demo password has a verified account on the live site, which skips the sign-up domain check. Share the passwords only with the people running a tour, rotate them afterward with `--rotate-passwords`, and remove the demo league when it's no longer needed.

Rotating a password also revokes the account's existing sessions, so whoever held the old password is signed out.

The Cloud Functions treat both accounts as demo accounts, by their `demo-` uid prefix and by the `demo: true` custom claim the script sets, and keep them inside the demo league:

- They can't create divisions, send invites, add players by email, or send feedback.
- They can't join another division with its code, and a real account can't join the demo league with its code, since the demo leader could then read that account's private details.
- Matches the demo leader records on behalf of players send no email, because a placeholder added during a tour can carry any address.

Adding placeholders and assigning levels during a tour still works.
