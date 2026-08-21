# Science Olympiad Practice Tests

One site, three roles. Arsh and Anayat pick their name and take 30-question tests; you unlock the coach side with a passcode to upload material and approve questions. Scores live in DynamoDB, so any computer works.

```
Browser (Amplify Hosting)  --POST-->  Lambda Function URL  -->  DynamoDB
                                            |
                                            +--> Gemini API (key stays server-side)
```

Your Gemini key never reaches the browser. The boys' devices never call Gemini at all — they only read approved questions.

**All instructions below are for Windows PowerShell.**

---

## Part 1 — Install the tools (once)

Open **PowerShell** (press Start, type `powershell`, press Enter).

### AWS CLI

```powershell
winget install -e --id Amazon.AWSCLI
```

If `winget` isn't recognised, download the installer instead: <https://awscli.amazonaws.com/AWSCLIV2.msi> — run it, click through, done.

**Close PowerShell and open a new one.** The installer edits your PATH and the old window won't see it. Then check:

```powershell
aws --version
```

You should get something like `aws-cli/2.x.x Windows/10`.

### Node.js

```powershell
winget install -e --id OpenJS.NodeJS.LTS
```

Again, new PowerShell window, then `node --version` should print v20 or higher.

### Git (only if you'll push to GitHub in Part 5)

```powershell
winget install -e --id Git.Git
```

---

## Part 2 — Get your keys

### AWS access keys

The CLI needs credentials. In the AWS console:

1. Search for **IAM** → **Users** → click your username.
2. **Security credentials** tab → **Create access key**.
3. Choose **Command Line Interface (CLI)**, tick the confirmation box, **Next**, **Create access key**.
4. Leave that page open — the secret is shown only once.

Back in PowerShell:

```powershell
aws configure
```

It asks four things. Paste the Access key ID, paste the Secret access key, enter `us-east-1` for region, and press Enter for output format.

Verify:

```powershell
aws sts get-caller-identity
```

If that prints your account number, you're set.

### Gemini API key

Get one at <https://aistudio.google.com/apikey>. Have it ready to paste — the deploy script will ask for it.

Set a spend limit while you're there. Question generation is cheap, but a limit keeps a mistake cheap.

---

## Part 3 — Deploy the backend

Unzip this project somewhere sensible, then:

```powershell
cd C:\path\to\sci-oly\deploy
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
.\deploy.ps1
```

That middle line lets PowerShell run the script. It applies only to this window and resets when you close it — you'll need it each time you run `deploy.ps1`.

The script asks for your Gemini key and a coach passcode of your choosing, then creates a DynamoDB table, an IAM role, the Lambda, and a public URL. Re-running it later updates everything in place rather than duplicating it.

It finishes by printing an **API URL**. Copy that — you need it next.

### Optional settings

You don't need any of these — `.\deploy.ps1` on its own uses sensible defaults. Change one only if you want something different, and put them all on a single line:

```powershell
.\deploy.ps1 -Region us-east-1 -Model gemini-3.7-flash -Students "Arsh,Anayat"
```

| Option | Default | Change it if |
|---|---|---|
| `-Region` | `us-east-1` | you want a region closer to you |
| `-Model` | `gemini-3.7-flash` | Google releases something newer |
| `-Students` | `Arsh,Anayat` | you're adding or renaming a student |

Pick a region now and stay with it. Re-running later with a different region builds a second, separate copy of everything rather than moving it, and the first copy keeps existing (and keeps costing).

---

## Part 4 — Run the site on your machine

```powershell
cd ..\web
copy .env.example .env
notepad .env
```

Replace the placeholder with your API URL, save, close Notepad. Then:

```powershell
npm install
npm run dev
```

Open the address it prints (usually <http://localhost:5173>). Choose **Coach**, enter your passcode, and add a subject.

### Filling a subject

1. Add a subject — one per event, e.g. *Meteorology*.
2. Upload study material. PDF, PNG, JPG, and plain text work. Word, PowerPoint, and Google Docs need exporting to PDF first (in Docs: **File → Download → PDF**).
3. Click **Write questions**. Twenty takes about a minute.
4. Work through the review queue. Check the marked answer on each one, fix anything wrong, then approve.

A subject needs 10 approved questions before students can see it, and 30 before tests stop repeating. Aim for 100+ per event so tests stay fresh.

**File size limit is 4 MB.** Bigger PDFs get rejected — split them by chapter and upload the pieces. That produces better outlines anyway.

Add more material any time. New questions draw on everything uploaded so far, and the app avoids repeating existing ones.

---

## Part 5 — Put it online

Push the project to a GitHub repo. From the project root:

```powershell
cd C:\path\to\sci-oly
git init
git add .
git commit -m "Science Olympiad practice site"
git branch -M main
git remote add origin https://github.com/YOUR-USERNAME/YOUR-REPO.git
git push -u origin main
```

`.gitignore` already keeps `.env` and `node_modules` out, so your API URL doesn't get committed.

Then in the AWS console: **Amplify → Create new app → GitHub**, authorise, pick the repo, and set:

| Setting | Value |
|---|---|
| App root directory | `web` |
| Build command | `npm run build` |
| Output directory | `dist` |
| Environment variable | `VITE_API_URL` = your API URL |

Amplify redeploys on every `git push`. Send the boys the URL it gives you.

---

## Running it day to day

**You:** upload new material as the season goes on, generate a batch, approve what's good.

**Them:** open the URL, tap their name, pick a subject, take the test. Results show every miss with the correct answer and why. The last five scores plot on each subject card.

Answers are withheld from the browser until a test is handed in — the answer key isn't sitting in the network tab.

---

## Costs

DynamoDB and Lambda stay inside AWS's always-free allowances at this volume. Amplify hosting bills bandwidth and build minutes; three users runs well under $1/month.

Gemini 3.7 Flash is $0.75 per million input tokens and $3.75 per million output tokens as introductory pricing through December 31, 2026, rising to $1.50 and $7.50 after that. A batch of twenty questions costs a few cents.

Set a budget alarm anyway: **Billing → Budgets → Create budget**, monthly, $5, email alert.

---

## Changing things

**Different students** — `.\deploy.ps1 -Students "Arsh,Anayat,Sam"`

**Different model** — `.\deploy.ps1 -Model gemini-3.7-flash`. Note that Gemini 2.5 models shut down in October 2026, so don't pin to those.

**Change the passcode** — re-run `.\deploy.ps1` and enter a new one.

**Lock the API to your domain** — once Amplify gives you a URL, open `deploy\lambda\index.mjs`, replace the `*` in `access-control-allow-origin` with that domain, and re-run `.\deploy.ps1`.

---

## When something breaks

**"cannot be loaded because running scripts is disabled"** — you skipped the `Set-ExecutionPolicy` line in Part 3. Run it, then try again.

**"aws is not recognized"** — you're in the PowerShell window that was open before installing. Close it, open a new one.

**"AWS CLI isn't signed in"** — run `aws configure` (Part 2).

**"blocked by CORS policy" / "No 'Access-Control-Allow-Origin' header"** — the Function URL's CORS setting is missing. Re-run `.\deploy.ps1`; it applies the setting on every run, including to a backend that's already deployed.

**"Could not reach the server"** — `VITE_API_URL` is missing or wrong. It must be the full `https://...lambda-url...on.aws/` including the trailing slash. After editing `.env`, stop `npm run dev` with Ctrl+C and start it again — Vite only reads `.env` at startup.

**"Wrong coach passcode"** — the browser cached an old one. Clear site data, or open an InPrivate window.

**"Gemini API returned 400 / 403"** — bad or restricted key. Check it at <https://aistudio.google.com/apikey> and re-run `.\deploy.ps1` with a fresh one.

**"Nothing testable found in <file>"** — usually a scanned PDF whose text isn't legible, or a cover page. Try a clearer scan.

**"Gemini ran out of output space"** — lower the batch count and generate again.

**Generation stalls partway** — a batch failed. Questions already written are kept; click **Write questions** again to top up.

**Anything else** — check the Lambda logs:

```powershell
aws logs tail /aws/lambda/sci-oly-api --follow --region us-east-1
```

---

## A note on question quality

Generated questions are usually accurate, but not always. A wrong answer key teaches a wrong fact right before a competition, which is worse than no practice at all. The review queue exists for that reason — read each question before approving it, especially for topics you know well enough to catch errors in.
