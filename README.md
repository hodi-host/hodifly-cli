# hodifly

Deploy from git on cPanel, from your own machine.

`hodifly` is the command line for [Hodifly](https://hodifly.app): connect a repository, and every push
builds and publishes to your cPanel hosting. This tool drives the same thing from a terminal, a
script, or CI.

One file, no dependencies, Node 18+. macOS, Linux and Windows.

## Install

Use whichever package manager you already have:

- `pnpm add -g hodifly`
- `npm i -g hodifly`
- `yarn global add hodifly`.

## Sign in

Open **Hodifly → API** in cPanel and press *Create an API token*. It hands you a complete command:

```
hodifly login --host server.example.com --user myaccount --token ...
```

Or run `hodifly login` with no arguments and it asks for the three values, reading the token without
echoing it.

Credentials are stored in `~/.hodifly/config.json`, readable only by you. The token is an ordinary
cPanel API token carrying your own privileges: revoke it any time under **Manage API Tokens**.

## Use

```
hodifly projects                       # what you have, and how the last build went
hodifly deploy my-site                 # build and publish the current branch head
hodifly ls my-site --prod              # the deployments you could roll back to
hodifly rollback my-site <deployment>  # instant: the release is already on disk
hodifly logs my-site                   # build output, newest deployment by default
hodifly remove my-site                 # forget the project (files on disk are kept)
```

Create a project from a repository:

```
hodifly projects add \
  --repo my-org/my-site \
  --domain example.com \
  --build-command "npm run build" \
  --output-directory dist
```

Change a setting on a project that already exists:

```
hodifly projects set my-api --startup dist/main.js   # the file Passenger boots (NestJS builds here)
hodifly projects set my-site --build-command ""      # an empty value clears a field
hodifly projects set my-site --previews 0            # a value turns a switch off
```

It is a patch: only what you name changes, and nothing is built until the next deploy. The domain,
the folder on the account and the repository are not editable here, because those belong to the
installation rather than to the project - a repository published to a second domain is a second
project. A repository carrying a `hodifly.json` needs none of this: what that file declares wins on
every deploy.

`hodifly --help` lists every option. They are named the way Vercel names them: `--build-command`,
`--output-directory`, `--root-directory`, `--framework`.

## Push from your machine (no GitHub, no GitLab)

A project can also start from nothing: Hodifly hosts an empty repository on `git.hodifly.app`,
and you push to it. The first push detects the framework and deploys; every later push to the
branch deploys too. It is the path for an AI agent working in a folder on your machine.

```
hodifly projects add --push --domain example.com
git remote add hodifly https://git.hodifly.app/<project id>.git
git push hodifly main
```

git asks for credentials: any username, and the **push token** as the password. The token is
shown once, by `projects add --push` or by `hodifly token my-site`; `hodifly remote my-site`
lists the address and the tokens (never their values), `hodifly token my-site --revoke <id>`
revokes one. Keep a copy of your code: the repository on Hodifly is a deploy mirror, not a
backup.

## Environment variables

A project's variables are stored on the server, encrypted, and written into the app's `.env` on
every deploy. Editing them here edits that stored set; nothing changes on the site until the next
deploy, so add `--deploy` to build straight away. (A `.env` edited by hand on the server does not
last: the next deploy rewrites it.)

```
hodifly env my-site                         # names, set or empty, build-only marked; no values
hodifly env --show my-site                  # the same with the values
hodifly env get DATABASE_URL my-site        # the raw value, for scripts
hodifly env set APP_DEBUG=0 MAIL_FROM=hi@example.com my-site
hodifly env set SENTRY_AUTH_TOKEN=- my-site --build-only   # value read from stdin, not typed on the line
hodifly env unset OLD_KEY my-site --deploy
hodifly env import .env.production my-site  # merge a dotenv file (--replace: the file becomes the whole set)
hodifly env export my-site > .env.backup    # dotenv, values double-quoted, imports back unchanged
hodifly env edit my-site                    # open them in $EDITOR, review the diff, apply in one call
```

- **The project** is the argument left over once keys and files are taken, or `--project NAME`
  when it could be mistaken for a variable name. With a single project on the account it can be
  left out.
- **`KEY=-`** reads that value from standard input (`pbpaste | hodifly env set KEY=- my-site`), or
  asks for it without echo on a terminal, so a secret never lands in shell history.
- **Build-only** variables reach the build and are kept out of the running app. `edit` and
  `export` mark them with a `# build-only` line directly above the variable.
- **`edit`** writes the variables to a private temporary file (owner-only, deleted afterwards),
  opens `$VISUAL` or `$EDITOR` (`vi`, or Notepad on Windows), then shows what was added, changed
  and removed, by name only, and asks before sending anything.
- **`--show`, `get` and `export` print secrets.** Redirect them rather than leave them on screen;
  the CLI warns when they go to a terminal.

Files are read the usual dotenv way: `#` comments, an optional `export ` prefix, `'single quotes'`
taken literally, `"double quotes"` understanding `\n`, `\"` and `\\` and spanning several lines,
and a ` #` starting a comment after an unquoted value.

## Databases

`db create` makes a MySQL or PostgreSQL database, a user with a generated password, and gives that
user all privileges on it, in one command. The cPanel prefix (`youruser_`) is added when missing.

```
hodifly db                                        # databases on the account, with their users
hodifly db create shop --project my-site --deploy # settings straight into the project, then deploy
hodifly db create blog --engine postgresql --project my-blog
hodifly db create crm >> .env                     # no project: the .env lines go to stdout
```

- **With `--project`**, the connection settings go into that project's environment variables and
  are never printed: `DATABASE_URL` (Rails, Django, Symfony, Prisma...) and `DB_CONNECTION`,
  `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME`, `DB_PASSWORD` (Laravel, CodeIgniter,
  CakePHP...), both every time: an app ignores what it does not read. The project is
  checked before anything is created, so a typo leaves no orphan database.
- **Without it**, the same lines are printed on standard output and the summary on
  standard error, so `>> .env` keeps only what belongs in the file. The password is shown once.
- `--user` names the user when it should differ from the database. Nothing here deletes: remove a
  database in cPanel.

These are the rules the Hodi MCP server follows for `create_database`, so a database made by your
AI assistant and one made here look the same.

## From Docker

`import` reads a `Dockerfile` and a `docker-compose.yml` and turns them into a Hodifly project.
Nothing runs Docker and nothing is built on your machine: the files are read for what Hodifly
needs to know, and what a container brings that Hodifly does itself (the web server, TLS,
installing dependencies) is left behind.

```
hodifly import                                   # the plan, and a hodifly.json next to the code
hodifly import --dry-run                         # the plan only, nothing written
hodifly import --domain shop.example.com --push  # ...and create the project, variables, databases
hodifly import api --domain api.example.com --repo my-org/mono --deploy
```

What is read:

| From | Becomes |
| ---- | ---- |
| The last stage's base image (`node:20`, `php:8.3-apache`, `python:3.12`...) | `mode` and `runtime` |
| An nginx / httpd / Caddy image serving what a build stage copied into it | a static site, its `output` folder |
| `RUN npm run build`, `next build`, `collectstatic`... | the build command (installs are dropped: Hodifly runs them) |
| `CMD ["node", "dist/main.js"]`, or `npm start` and its script | `startup` |
| `APACHE_DOCUMENT_ROOT` | `docroot` |
| `ENV`, compose `environment` and `env_file` | environment variables (`ARG`, build args and `FOO=bar npm run build`: build-only) |
| The app's named volumes and `VOLUME`s inside its folder | `persist` (bind mounts never: they share a folder of your machine, often the code itself) |
| A MySQL, MariaDB or PostgreSQL service | a database on your account, `DATABASE_URL` and `DB_*` set, and the app's own `*_HOST`, `*_PASSWORD`... filled in |

What it says rather than guesses: a language Hodifly does not run (Go, Java, Rust, .NET: keep
Docker on a Hodi virtual server), system packages and PHP extensions installed in the image,
other services (Redis, Elasticsearch...), workers, variables that point at another container,
and development values (`APP_DEBUG=true`, `NODE_ENV=development`). Variable values are never
printed.

- The app service is the one built from this folder; `--service NAME` when several are. Its
  `build.target` picks the Dockerfile stage (`--target` otherwise). A build context in a
  sub-folder becomes the project's root directory, and `hodifly.json` is written there.
- `${VAR}` in the compose file is filled from the `.env` next to it, never from your shell. Only
  for `extends` and `include` is `docker compose config` asked, in the same bare environment.
- `env_file`, build contexts and Dockerfiles outside the folder are not read.
- Database settings move to the new database by group (`DB_HOST`, `DB_USER`, `DB_PASSWORD`...):
  a group whose address points elsewhere (`ANALYTICS_DB_HOST=stats.example.com`) stays as it is,
  and a driver name (`QUEUE_CONNECTION=database`) is never taken for an address.
- `env.required` in `hodifly.json` lists only what is left to set and the database settings,
  since a missing required name stops the deploy.
- `hodifly.json` is written next to the code and never over an existing one (`--force`). Commit it.
- `--mode`, `--runtime`, `--build-command`, `--output-directory`, `--docroot` and `--startup`
  override what was read. `--name`, `--directory` and `--branch` work as for `projects add`.
- Creating needs `--yes` when not on a terminal. If a step fails after the project exists, the
  message says what is left to do.

## More than one account

Hosting accounts live on different servers, so `hodifly login` remembers each one as a profile and
records which projects and domains it serves. After that you name the site, not the server:

```
hodifly deploy blog.example.com    # finds the account, and the project on that domain
hodifly profiles                   # the accounts you are signed in to
hodifly use work                   # pick the default
hodifly refresh                    # re-read what each account has
```

A name that exists on two accounts is never guessed at: you are told, and asked to add
`--profile <name>`.

## Scripting

`--json` prints the raw API response for any command. Every command is one call to the
`Cpanel::API::Hodifly` UAPI module on your server, so anything here can be done with plain HTTP:

```
curl -H "Authorization: cpanel USER:TOKEN" \
  --data-urlencode "project=my-site" \
  https://server.example.com:2083/execute/Hodifly/create_deployment
```

| Command | UAPI function |
| --- | --- |
| `projects` | `list_projects` |
| `projects add` | `create_project` |
| `remote` | `list_push_tokens` |
| `token` | `create_push_token`, `revoke_push_token` |
| `projects set` | `update_project` |
| `deploy` | `create_deployment` |
| `ls` | `list_deployments` |
| `rollback` | `rollback_deployment` |
| `logs` | `get_deployment_logs` |
| `remove` | `delete_project` |
| `env`, `env --show`, `env get`, `env export` | `list_env` (`reveal=1` for values) |
| `env set`, `env unset`, `env edit` | `set_env` |
| `env import` | `import_env` |

Variable values are only ever sent in the POST body, never in a URL, so they stay out of the
server's access logs.

## Environment

| Variable | Effect |
| --- | --- |
| `HODIFLY_HOST`, `HODIFLY_USER`, `HODIFLY_TOKEN` | Use these credentials for one command, ignoring saved profiles |
| `HODIFLY_PROFILE` | Use that saved profile |
| `HODIFLY_CONFIG_DIR` | Where profiles live (default `~/.hodifly`) |
| `HODIFLY_INSECURE=1` | Accept a cPanel server whose TLS certificate does not validate |
| `VISUAL`, `EDITOR` | The editor `hodifly env edit` opens |

## Requirements

Node 18 or newer, and a cPanel server running Hodifly. The API listens on port 2083, so a network
that blocks it will block this too.

## Licence

MIT
