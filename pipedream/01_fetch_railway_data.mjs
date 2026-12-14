import { axios } from "@pipedream/platform";

/**
 * Pipedream Node.js Step: Fetch Live Status, Schedule, and Seat Availability
 * using irctc.dev (recommended, no credit card required) or RapidAPI.
 */
export default defineComponent({
  props: {
    provider: {
      type: "string",
      default: "irctc_dev",
      options: ["irctc_dev", "rapidapi"],
      label: "Railway API Provider",
    },
    apiKey: {
      type: "string",
      secret: true,
      label: "API Key (irctc.dev x-api-key OR RapidAPI Key)",
    },
    rapidApiHost: {
      type: "string",
      default: "irctc1.p.rapidapi.com",
      optional: true,
      label: "RapidAPI Host (only when provider = rapidapi)",
    },
    trainNo: {
      type: "string",
      default: "12951",
      label: "Train Number",
    },
    startDay: {
      type: "string",
      default: "1",
      label: "Start Day (RapidAPI only)",
    },
    fromStationCode: {
      type: "string",
      optional: true,
      label: "From Station Code (e.g. MMCT)",
    },
    toStationCode: {
      type: "string",
      optional: true,
      label: "To Station Code (e.g. NDLS)",
    },
    date: {
      type: "string",
      optional: true,
      label: "Journey Date (YYYY-MM-DD or DD-MM-YYYY)",
    },
    classType: {
      type: "string",
      default: "3A",
      label: "Class Type (SL, 3A, 2A, 1A, CC)",
    },
    quota: {
      type: "string",
      default: "GN",
      label: "Quota (GN, TQ, PT)",
    },
  },
  async run({ $ }) {
    const toDdMmYyyy = (d) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d || "").trim());
      return m ? `${m[3]}-${m[2]}-${m[1]}` : String(d || "").trim();
    };

    const checkSeats = Boolean(
      this.fromStationCode && this.toStationCode && this.date
    );

    if (this.provider === "irctc_dev") {
      const headers = {
        "x-api-key": this.apiKey,
        accept: "application/json",
      };
      const base = "https://api.irctc.dev/api/v1";

      const safeGet = async (url, params) => {
        try {
          const data = await axios($, { method: "GET", url, headers, params });
          return { ok: true, data };
        } catch (err) {
          return {
            ok: false,
            error: err.response?.data?.message || err.response?.data?.error || err.message,
          };
        }
      };

      const [liveStatus, schedule, seatAvailability] = await Promise.all([
        safeGet(`${base}/live/${this.trainNo}`),
        safeGet(`${base}/trains/${this.trainNo}`),
        checkSeats
          ? safeGet(`${base}/trains/${this.trainNo}/availability`, {
              from: this.fromStationCode.toUpperCase(),
              to: this.toStationCode.toUpperCase(),
              date: toDdMmYyyy(this.date),
              class: this.classType.toUpperCase(),
              quota: this.quota.toUpperCase(),
            })
          : Promise.resolve({ ok: true, skipped: true }),
      ]);

      return { provider: "irctc_dev", trainNo: this.trainNo, liveStatus, schedule, seatAvailability };
    }

    const headers = {
      "X-RapidAPI-Key": this.apiKey,
      "X-RapidAPI-Host": this.rapidApiHost,
    };
    const baseUrl = `https://${this.rapidApiHost}/api/v1`;

    const safeRapidGet = async (path, params) => {
      try {
        const data = await axios($, {
          method: "GET",
          url: `${baseUrl}${path}`,
          headers,
          params,
        });
        return { ok: true, data };
      } catch (err) {
        return {
          ok: false,
          error: err.response?.data?.message || err.message,
        };
      }
    };

    const liveStatus = await safeRapidGet("/liveTrainStatus", {
      trainNo: this.trainNo,
      startDay: this.startDay,
    });
    const schedule = await safeRapidGet("/getTrainSchedule", {
      trainNo: this.trainNo,
    });
    const seatAvailability = checkSeats
      ? await safeRapidGet("/checkSeatAvailability", {
          trainNo: this.trainNo,
          fromStationCode: this.fromStationCode.toUpperCase(),
          toStationCode: this.toStationCode.toUpperCase(),
          date: this.date,
          classType: this.classType.toUpperCase(),
          quota: this.quota.toUpperCase(),
        })
      : { ok: true, skipped: true };

    return { provider: "rapidapi", trainNo: this.trainNo, liveStatus, schedule, seatAvailability };
  },
});
