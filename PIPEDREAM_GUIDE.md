# Indian Railways Workflow Using Pipedream (Complete & Fixed Guide)

This guide fixes the missing steps and expression bugs from the original draft, and uses **`irctc.dev`** (10,000 free credits, Google login, no credit card required) so you don't get blocked by RapidAPI subscription cards.

---

## Final Workflow Architecture

```text
HTTP / Webhook Trigger (steps.trigger)
   ↓
[1] get_live_status         (GET https://api.irctc.dev/api/v1/live/{{trainNo}})
   ↓
[2] get_train_schedule      (GET https://api.irctc.dev/api/v1/trains/{{trainNo}})
   ↓
[3] check_seat_availability (GET https://api.irctc.dev/api/v1/trains/{{trainNo}}/availability)
   ↓
[4] groq_summary            (POST https://api.groq.com/openai/v1/chat/completions)
   ↓
[5] send_email              (Gmail: Send Email with AI summary)
```

> **Shortcut:** Instead of adding 3 separate HTTP steps, you can use a single Node.js code step with [`pipedream/01_fetch_railway_data.mjs`](./pipedream/01_fetch_railway_data.mjs) and [`pipedream/02_groq_summary.mjs`](./pipedream/02_groq_summary.mjs).

---

## Step 1: Create Workflow & Webhook Trigger

1. Open [Pipedream](https://pipedream.com/) and sign in with Google or GitHub.
2. Click **New Workflow** → **HTTP / Webhook Requests** → **New Requests** → **Continue**.
3. Send a test POST payload to your webhook URL:
   ```json
   {
     "trainNo": "12951",
     "fromStationCode": "MMCT",
     "toStationCode": "NDLS",
     "date": "20-12-2026",
     "classType": "3A",
     "quota": "GN"
   }
   ```

---

## Step 2: Get Free Indian Railways API Key (`irctc.dev`)

1. Open [irctc.dev Developer Dashboard](https://irctc.dev/dashboard) and sign in with Google (**10,000 free credits**, no credit card required).
2. Click **+ New Key** and copy your key (`re_live_...`).

---

## Step 3: Add Live Train Status Step

1. Click **+** → **HTTP / Webhook** → **Send any HTTP Request** and rename the step to `get_live_status`.
2. Configure:
   - **Method:** `GET`
   - **URL:** `https://api.irctc.dev/api/v1/live/{{steps.trigger.event.body.trainNo || "12951"}}`
   - **Headers:**
     - `x-api-key`: `YOUR_IRCTC_DEV_API_KEY`
     - `accept`: `application/json`
3. Click **Test**.

---

## Step 4: Add Train Schedule Step

1. Click **+** → **HTTP / Webhook** → **Send any HTTP Request** and rename the step to `get_train_schedule`.
2. Configure:
   - **Method:** `GET`
   - **URL:** `https://api.irctc.dev/api/v1/trains/{{steps.trigger.event.body.trainNo || "12951"}}`
   - **Headers:**
     - `x-api-key`: `YOUR_IRCTC_DEV_API_KEY`
     - `accept`: `application/json`
3. Click **Test**.

---

## Step 5: Add Seat Availability Step

1. Click **+** → **HTTP / Webhook** → **Send any HTTP Request** and rename the step to `check_seat_availability`.
2. Configure:
   - **Method:** `GET`
   - **URL:** `https://api.irctc.dev/api/v1/trains/{{steps.trigger.event.body.trainNo || "12951"}}/availability`
   - **Query Params** (note `date` uses `DD-MM-YYYY`):
     - `from`: `{{steps.trigger.event.body.fromStationCode || "MMCT"}}`
     - `to`: `{{steps.trigger.event.body.toStationCode || "NDLS"}}`
     - `date`: `{{steps.trigger.event.body.date || "20-12-2026"}}`
     - `class`: `{{steps.trigger.event.body.classType || "3A"}}`
     - `quota`: `{{steps.trigger.event.body.quota || "GN"}}`
   - **Headers:**
     - `x-api-key`: `YOUR_IRCTC_DEV_API_KEY`
     - `accept`: `application/json`
3. Click **Test**.

---

## Step 6: Add Groq AI Summary Step (Fixing `[object Object]` Bug)

> **Why the original guide fails:** Putting `{{steps.custom_request.$return_value}}` directly inside a JSON string serializes as `[object Object]` or breaks JSON escaping. Use `JSON.stringify(...)` instead.

1. Create a free API key at [Groq Console Keys](https://console.groq.com/keys).
2. Add **HTTP / Webhook** → **Send any HTTP Request** and rename the step to `groq_summary`.
3. Configure:
   - **Method:** `POST`
   - **URL:** `https://api.groq.com/openai/v1/chat/completions`
   - **Headers:**
     - `Authorization`: `Bearer YOUR_GROQ_API_KEY`
     - `Content-Type`: `application/json`
   - **Body (Raw JSON):**
     ```json
     {
       "model": "openai/gpt-oss-20b",
       "messages": [
         {
           "role": "system",
           "content": "Summarize Indian Railways data clearly in 3 short sections: Live Status, Schedule Highlights, and Seat Availability."
         },
         {
           "role": "user",
           "content": {{JSON.stringify("Live Status: " + JSON.stringify(steps.get_live_status.$return_value.data) + "\nSchedule: " + JSON.stringify(steps.get_train_schedule.$return_value.data) + "\nSeat Availability: " + JSON.stringify(steps.check_seat_availability.$return_value))}}
         }
       ]
     }
     ```
4. Click **Test** and verify `choices[0].message.content` contains the formatted summary.

---

## Step 7: Add Gmail Step (Including the AI Summary)

1. Click **+** → search **Gmail** → **Send Email**.
2. Connect your Gmail account via OAuth and allow permissions.
3. Configure:
   - **To:** Your email address (or `{{steps.trigger.event.body.emailTo}}`)
   - **Subject:** `Train Report: {{steps.get_live_status.$return_value.data.trainName || steps.trigger.event.body.trainNo}}`
   - **Body (Plain Text):**
     ```text
     Train Name: {{steps.get_live_status.$return_value.data.trainName || "N/A"}}
     Current Station: {{steps.get_live_status.$return_value.data.currentLocation || "Unavailable"}}

     --- AI Summary (Groq) ---
     {{steps.groq_summary.$return_value.choices[0].message.content}}
     ```
4. Click **Test** and **Deploy**.
