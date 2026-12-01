import { Markdown } from "@/components/app/Markdown";
import { PublicPage } from "./PublicFrame";

const CONTROLLER = `Stefan Ruzitschka
c/o Autorenglück #15579
Albert-Einstein-Straße 47
02977 Hoyerswerda
Germany

Email: [hello@intar.dev](mailto:hello@intar.dev)`.replaceAll("\n", "  \n");

const IMPRINT = `## Provider (§ 5 DDG)

${CONTROLLER}

## Responsible for content (§ 18 (2) MStV)

Stefan Ruzitschka, address as above.
`;

const PRIVACY = `Last updated: 1 December 2026

## Controller

${CONTROLLER}

Write to this address with any question about your data or to use your rights.

## Visiting the site

intar.dev is served by Cloudflare, Inc. (USA). For every request your browser
sends its IP address, the address of the page, the time, and the browser's user
agent. Cloudflare needs these to deliver the page and to defend the site against
attacks. Our server logs and traces, which include your IP address, leave
query strings out and go to Grafana Labs (USA, data kept in Grafana Cloud's European region), where we
use them to find faults. Logs and traces are deleted after 14 days.

Legal basis: Art. 6 (1) (f) GDPR. Our legitimate interest is a secure site that
works.

## Error and performance reports

On intar.dev the page reports errors, load times and how long a scenario takes
to start. Before anything is sent, the page removes query strings, user names
and any other values from addresses, and the text of error messages. The
reports go to our own server, which passes on only their content to Grafana
Labs, so your browser never contacts Grafana and the reports carry no IP
address. Like every request, the one that delivers them appears in our server
logs (see above). Nothing is stored in your browser for this. Reports are deleted after 14 days. Nothing is used for
advertising or to follow you across sites.

Legal basis: Art. 6 (1) (f) GDPR. Our legitimate interest is finding and fixing
faults.

## Cookies and local storage

We set the cookies that keep you signed in and protect sign-in against forgery,
and a \`sidebar_state\` cookie that remembers for a year whether you closed the
app's sidebar. Your browser also keeps your light or dark theme choice. When
you connect to a scenario with your own SSH client, its temporary key is kept
in session storage until it expires or you close the tab. We use no tracking
or advertising cookies, so there is no cookie banner.

Legal basis: § 25 (2) No. 2 TDDDG.

## Your account

You sign in with GitHub or with your organization's single sign-on. We then
receive and store your name, user name, email address, profile picture
address, and the ID of your account with that provider. For each signed-in
session we store your IP address and user agent, to show you your sessions and
to detect misuse. We do not show profile pictures, so using the site does not
load anything from GitHub.

When you sign in with GitHub, GitHub, Inc. (USA) processes your data under its
own privacy statement. Organization sign-in is run by your organization, which
decides what it shares with us.

Legal basis: Art. 6 (1) (b) GDPR, as we need the data to provide your account.

## Scenarios and runs

A scenario runs on virtual machines hosted by Hetzner Online GmbH (Germany,
data centers in the EU). To check your repair and to replay a run
afterwards, we store the result of each check, the hints you used, and a
recording of your terminal: what you typed and what the machine printed.
Recordings are stored with Cloudflare. If you share a run, anyone with its link
can watch it until you stop sharing. SSH public keys you add, and servers you
connect to Intar, are stored with your account.

When you run a scenario in the desktop app, it runs on your own computer. The
app downloads the scenario's machine images from our image server, hosted by
Contabo GmbH (Germany), which sees your IP address, and saves the result of
each run to your account.

If you take a course of an organization, its owners and admins see your name,
GitHub user name, and for each of its scenarios your progress and solve time.

Do not type passwords or other secrets of your own into a scenario terminal.

Legal basis: Art. 6 (1) (b) GDPR.

## Support forum

What you post in the support forum is shown with your name to other users of
the forum.

Legal basis: Art. 6 (1) (b) GDPR.

## Email

When you write to us, we use your address and message only to answer you.

Legal basis: Art. 6 (1) (b) GDPR if you write about a contract, otherwise
Art. 6 (1) (f) GDPR, our legitimate interest in answering you.

## Desktop app

The desktop app is downloaded from GitHub, which sees your IP address when you
download it.

## Processors and transfers outside the EU

We use Cloudflare, Inc., Grafana Labs, Hetzner Online GmbH and Contabo GmbH as
processors
under data processing agreements. Cloudflare and Grafana Labs are based in the
USA. Transfers to Cloudflare rely on its certification under the EU-US Data
Privacy Framework (Art. 45 GDPR), transfers to Grafana Labs on the European
Commission's standard contractual clauses (Art. 46 (2) (c) GDPR). GitHub
is a separate controller for its sign-in and downloads.

## How long we keep data

Your account data is kept until you ask us to delete your account. Then we
delete your sign-in accounts, sessions, SSH keys and invitations, stop your
running scenarios and shared runs, and replace your name, user name and email
address with "Deleted user". Your past runs, their recordings and your forum
posts stay, shown as "Deleted user" and no longer linked to you. If you want
those removed too, say so when you ask, and we delete them. Shared run links end
when you stop sharing. Data we must keep by law is kept for the period the law
requires.

## Your rights

You have the right to access (Art. 15 GDPR), rectification (Art. 16),
erasure (Art. 17), restriction of processing (Art. 18), data portability
(Art. 20), and to object to processing based on Art. 6 (1) (f) (Art. 21).
To delete your account or use any other right, write to
[hello@intar.dev](mailto:hello@intar.dev).

You may also complain to a data protection supervisory authority, in
particular in the EU member state where you live or work (Art. 77 GDPR).

You need not give us any data, but without the sign-in data you cannot use an
account. We make no automated decisions about you within the meaning of
Art. 22 GDPR.
`;

function LegalPage({ title, children }: { title: string; children: string }) {
  return (
    <PublicPage>
      <article className="mx-auto w-full max-w-3xl px-[var(--page-inset)] py-10">
        <h1 className="text-page-title mb-8">{title}</h1>
        <Markdown headingOffset={1}>{children}</Markdown>
      </article>
    </PublicPage>
  );
}

export function Imprint() {
  return <LegalPage title="Legal notice (Impressum)">{IMPRINT}</LegalPage>;
}

export function Privacy() {
  return <LegalPage title="Privacy policy">{PRIVACY}</LegalPage>;
}
