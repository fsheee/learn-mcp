---
name: monthly-sales-review
description: How to prepare a monthly, quarterly or period sales review for a Stockroom company - which sales tools to call in what order, which widget to open, and how to write the summary. Use when the user asks for a review of sales, revenue, orders, products or rep performance.
---

# Monthly sales review

A review is a procedure, not one tool call. Follow these steps in order and let
the tools do the counting.

## 1. Fix the period

- Ask which month or quarter if the user did not say, and confirm the year.
- Pass an ISO 8601 timestamp with a time zone, for example
  `fromDate: "2026-01-01T00:00:00Z"`, `toDate: "2026-02-01T00:00:00Z"`.
- Say the period you used in the first line of the answer.

## 2. Get the numbers from tools

| What you need | Tool and arguments |
| --- | --- |
| Revenue over time, by month | `get_sales_summary` with `groupBy: "month"`, `fromDate`, `toDate` |
| Leaders by product or customer | `get_sales_summary` with `groupBy: "product"` or `"customer"`, `limit` |
| A named question, such as average order value | `answer_business_question` with `question`, for example `average_order_value` |
| The orders behind a number | `list_orders` with `fromDate`, `toDate`, optional `status` |
| One order and its line items | `get_order` with `orderId` |
| Policy that applies to the period | `search_sales_policy` with `query` |

Rules that apply on every call:

- Every tool acts for the signed-in company. Never ask for, or pass, a company or
  user ID.
- Amounts, counts and totals come from tool output. Do not add, subtract or
  estimate figures in the reply; if two tools disagree, report the difference
  instead of choosing one.
- `get_sales_summary` opens a bar chart and `list_orders` opens an orders table.
  Refer to what the widget shows and keep the prose about what it means.
- Page with the returned `nextCursor` (pass it as `cursor`) and stop when it is
  null. Do not summarise a partial page as the whole period.
- When a result is empty, say the period has no matching data. Never fill the gap
  with an estimate or an example.

## 3. Compare with the plan

If the company playbook skill is loaded, compare the period against its monthly
and quarterly targets, and quote those targets as the company's data. If no
playbook is available, ask whether targets exist instead of assuming them.

## 4. Write the review

Keep the default answer under about 250 words unless the user asks for more:

1. Headline: revenue, order count and average order value for the period.
2. Two or three wins, each naming the customer, product or rep the tool returned.
3. Two or three concerns, again from the data.
4. Three next actions, each with an owner the user can confirm.

Name the tool and period behind each figure. Do not draft a review that claims
data you did not read.

## 5. Do not

- Do not create, change or cancel orders during a review. `create_order` is a
  separate action the user confirms.
- Do not invent customers, products or sales reps the tools did not return.
- Do not present last month's figures as this month's when the period is empty.
