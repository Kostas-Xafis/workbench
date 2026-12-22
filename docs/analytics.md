# Project analytics

Open **Analytics** beside **Usage**, or choose **More → Analytics** on a phone. Opening from a project on desktop starts with that project. Choose **All projects** to compare the active projects in the current organization filter. The board owner can use Analytics on the local computer or on a paired device on the cloud board.

Pick 7, 30 or 90 days. The last day is today so far, in UTC. The metric menu changes the trend and ranks the projects. Select a project name for its daily readings. Point at the chart or use the arrow keys to inspect a day and the corresponding day of the previous period. The project, range, metric and currency have shareable addresses inside the board.

## What the numbers mean

- **Visits, signups and revenue** add up the days that reported. Revenue uses the currency in the feed, in major units such as euros. When projects report different currencies, the currency menu switches between them. The board does no exchange-rate conversion.
- **Users, paying users and trials** show the latest account counts each project reported within the period. A person with accounts in two projects counts once in each. The chart plots only measured days.
- **Paid share** divides paying users by total users across projects whose latest counts refer to the same date within each project. Trials and paying accounts must be separate.
- **A dash** means no reading. A zero is a measurement. A partial total has missing days. Changes use the preceding period of equal length and require the same projects, all days for daily totals and both end dates for account counts. No percentage is shown against a zero baseline.

## Adding data

**Add data → One day** records figures for one project. **Import CSV** reads a file or pasted rows, with a header. Include the date and any metrics you have. Leave values blank to preserve existing readings. Each date can appear once per import. A bad row rejects the entire import.

```csv
date,visits,signups,users,paying,trials,revenue,currency
2026-01-03,420,12,150,18,4,42.50,EUR
2026-01-04,510,9,159,19,3,36.00,EUR
```

**Cloudflare Web Analytics** connects one hostname per project. Enter its hostname, account ID and a [token with Account Analytics read permission](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/). The board queries the last 30 UTC days of sampled website visits. An absent day stays unmeasured. The token is sealed with the board’s [data source key](reports.md#data-sources). Report pages cannot use this connection. To disconnect it, run `wb unsource cloudflare-visits --project my-project`. Recorded figures stay on the board.

**Connect a feed** uses a project data source named `analytics`. It should answer GET at the base URL with a JSON array, one object per UTC day. The field names match the CSV header. Send numbers as numbers and provide a three-letter currency code with revenue.

```sh
wb source add analytics https://example.com/analytics --project my-project --header 'Authorization: Bearer {stdin}'
```

```json
[{"date":"2026-01-03","visits":420,"users":150,"paying":18,"revenue":42.50,"currency":"EUR"}]
```

A project with a report named `users` and an `admin` source ending in `/api/admin` also uses the existing Users report format. Workbench reads `GET /users`, counts `paid` and `trial` plans separately and backfills signup dates for current accounts over 180 days. Deleted accounts are absent from this history. A truncated list is rejected. Only aggregate counts go into Analytics. Paying counts start with the first reading.

Connected sources refresh daily while the board runs and when Analytics opens after a minute away. The refresh button requests new readings immediately. A source replaces only the fields and dates it supplies. When sources overlap, the Users report runs first, the JSON feed second and Cloudflare visits last. A failed read leaves the existing figures in place. The board stores daily history with its database and export. The page reads the latest 180 days for the 90-day comparison.
