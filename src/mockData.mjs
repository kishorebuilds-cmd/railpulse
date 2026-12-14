/**
 * Built-in mock payloads so all features work offline and in automated tests.
 */

const SAMPLE_TRAINS = {
  '17230': {
    trainName: 'SABARI EXPRESS',
    source: 'SC',
    sourceName: 'Secunderabad Jn',
    destination: 'TVC',
    destinationName: 'Thiruvananthapuram Central',
    currentStation: 'BZA',
    currentStationName: 'Vijayawada Jn',
    delayMinutes: 18,
    distanceCoveredKm: 412,
    totalDistanceKm: 1555,
    route: [
      { stopNumber: 1, stationCode: 'SC', stationName: 'Secunderabad Jn', arrival: 'Source', departure: '14:25', day: 1, distanceKm: 0 },
      { stopNumber: 8, stationCode: 'BZA', stationName: 'Vijayawada Jn', arrival: '20:10', departure: '20:20', day: 1, distanceKm: 412 },
      { stopNumber: 18, stationCode: 'RU', stationName: 'Renigunta Jn', arrival: '02:30', departure: '02:40', day: 2, distanceKm: 680 },
      { stopNumber: 28, stationCode: 'CBE', stationName: 'Coimbatore Jn', arrival: '10:15', departure: '10:20', day: 2, distanceKm: 1145 },
      { stopNumber: 35, stationCode: 'ERS', stationName: 'Ernakulam Jn', arrival: '14:15', departure: '14:20', day: 2, distanceKm: 1335 },
      { stopNumber: 41, stationCode: 'TVC', stationName: 'Thiruvananthapuram Central', arrival: '18:20', departure: 'Destination', day: 2, distanceKm: 1555 },
    ],
  },
  '12951': {
    trainName: 'NDLS TEJAS RAJ',
    source: 'MMCT',
    sourceName: 'MUMBAI CENTRAL',
    destination: 'NDLS',
    destinationName: 'NEW DELHI',
    currentStation: 'KOTA',
    currentStationName: 'Kota Jn',
    delayMinutes: 5,
    distanceCoveredKm: 920,
    totalDistanceKm: 1380,
    route: [
      { stopNumber: 1, stationCode: 'MMCT', stationName: 'MUMBAI CENTRAL', arrival: 'Source', departure: '17:00', day: 1, distanceKm: 0 },
      { stopNumber: 2, stationCode: 'BVI', stationName: 'BORIVALI', arrival: '17:20', departure: '17:22', day: 1, distanceKm: 30 },
      { stopNumber: 3, stationCode: 'ST', stationName: 'SURAT', arrival: '19:43', departure: '19:48', day: 1, distanceKm: 263 },
      { stopNumber: 4, stationCode: 'BRC', stationName: 'VADODARA JN', arrival: '21:06', departure: '21:16', day: 1, distanceKm: 392 },
      { stopNumber: 5, stationCode: 'KOTA', stationName: 'KOTA JN', arrival: '03:15', departure: '03:20', day: 2, distanceKm: 920 },
      { stopNumber: 6, stationCode: 'NDLS', stationName: 'NEW DELHI', arrival: '08:32', departure: 'Destination', day: 2, distanceKm: 1380 },
    ],
  },
};

export function getMockRailwayData({
  trainNo = '12951',
  startDay = '1',
  fromStationCode,
  toStationCode,
  date,
  classType = '3A',
  quota = 'GN',
}) {
  const known = SAMPLE_TRAINS[String(trainNo)] ?? {
    trainName: `EXPRESS ${trainNo}`,
    source: fromStationCode || 'NDLS',
    sourceName: fromStationCode ? `${fromStationCode} Jn` : 'New Delhi',
    destination: toStationCode || 'CSMT',
    destinationName: toStationCode ? `${toStationCode} Terminal` : 'Mumbai CSMT',
    currentStation: 'BPL',
    currentStationName: 'Bhopal Jn',
    delayMinutes: 12,
    distanceCoveredKm: 702,
    totalDistanceKm: 1540,
    route: [
      { stopNumber: 1, stationCode: fromStationCode || 'NDLS', stationName: 'Origin Station', arrival: 'Source', departure: '08:00', day: 1, distanceKm: 0 },
      { stopNumber: 2, stationCode: 'BPL', stationName: 'Bhopal Jn', arrival: '15:45', departure: '15:55', day: 1, distanceKm: 702 },
      { stopNumber: 3, stationCode: toStationCode || 'CSMT', stationName: 'Destination Station', arrival: '06:30', departure: 'Destination', day: 2, distanceKm: 1540 },
    ],
  };

  const journeyDate = date || new Date().toISOString().slice(0, 10);
  const fromCode = (fromStationCode || known.source).toUpperCase();
  const toCode = (toStationCode || known.destination).toUpperCase();

  return {
    liveStatus: {
      status: true,
      message: 'Success (Mock Data)',
      data: {
        train_number: String(trainNo),
        train_name: known.trainName,
        start_day: String(startDay),
        current_station_code: known.currentStation,
        current_station_name: known.currentStationName,
        currentLocation: known.currentStationName,
        locationStatus: 'running',
        delay_in_minutes: known.delayMinutes,
        currentDelayMin: known.delayMinutes,
        status_as_of: 'Mock live snapshot',
        next_stoppage_info: {
          next_station_name: known.destinationName,
          eta: '08:32',
        },
        distance_from_source_km: known.distanceCoveredKm,
        total_distance_km: known.totalDistanceKm,
        totalDistanceKm: known.totalDistanceKm,
        stops: known.route.map((stop, idx) => {
          const currentIdx = Math.max(
            0,
            known.route.findIndex((r) => r.stationCode === known.currentStation)
          );
          const stopStatus =
            idx < currentIdx ? 'passed' : idx === currentIdx ? 'current' : 'upcoming';
          return {
            stationCode: stop.stationCode,
            stationName: stop.stationName,
            day: stop.day,
            date: journeyDate.slice(5),
            arrives: stop.arrival === 'Source' ? null : stop.arrival,
            departs: stop.departure === 'Destination' ? null : stop.departure,
            delayMin: stopStatus === 'upcoming' ? Math.max(0, known.delayMinutes - 2) : known.delayMinutes,
            delayStr: known.delayMinutes > 0 ? `${known.delayMinutes} min late` : 'Right Time',
            isOnTime: known.delayMinutes <= 0,
            status: stopStatus,
            distanceKm: stop.distanceKm,
            platform: idx % 2 === 0 ? '2' : '4',
          };
        }),
      },
    },
    schedule: {
      status: true,
      message: 'Success (Mock Data)',
      data: {
        trainNumber: String(trainNo),
        trainName: known.trainName,
        runDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
        route: known.route,
      },
    },
    seatAvailability: {
      status: true,
      message: 'Success (Mock Data)',
      data: [
        {
          date: journeyDate,
          from: fromCode,
          to: toCode,
          classType: classType.toUpperCase(),
          quota: quota.toUpperCase(),
          current_status: 'AVAILABLE-0042',
          confirm_probability: '99%',
          fare_inr: classType.toUpperCase() === 'SL' ? 645 : 3165,
        },
        {
          date: shiftDate(journeyDate, 1),
          from: fromCode,
          to: toCode,
          classType: classType.toUpperCase(),
          quota: quota.toUpperCase(),
          current_status: 'RAC 14/RAC 11',
          confirm_probability: '86%',
          fare_inr: classType.toUpperCase() === 'SL' ? 645 : 3165,
        },
      ],
    },
  };
}

export function getMockTrainSearch({ fromStationCode = 'MMCT', toStationCode = 'NDLS', date }) {
  const from = fromStationCode.toUpperCase();
  const to = toStationCode.toUpperCase();
  return {
    success: true,
    data: [
      {
        trainNo: '12951',
        trainName: 'NDLS TEJAS RAJ',
        trainType: 'RAJDHANI',
        fromStation: from,
        toStation: to,
        departure: '17:00',
        arrival: '08:32',
        duration: '15h 32m',
        classes: ['1A', '2A', '3A'],
      },
      {
        trainNo: '12953',
        trainName: 'AG KRANTI RAJDHANI',
        trainType: 'RAJDHANI',
        fromStation: from,
        toStation: to,
        departure: '17:10',
        arrival: '09:43',
        duration: '16h 33m',
        classes: ['1A', '2A', '3A'],
      },
      {
        trainNo: '12903',
        trainName: 'GOLDEN TEMPLE MAIL',
        trainType: 'SUPERFAST',
        fromStation: from,
        toStation: to,
        departure: '18:45',
        arrival: '13:50',
        duration: '19h 05m',
        classes: ['1A', '2A', '3A', 'SL'],
      },
    ],
    date: date || new Date().toISOString().slice(0, 10),
  };
}

export function getMockFare({ trainNo = '12951', fromStationCode = 'MMCT', toStationCode = 'NDLS', quota = 'GN' }) {
  return {
    success: true,
    trainNumber: String(trainNo),
    trainName: SAMPLE_TRAINS[String(trainNo)]?.trainName || `Train ${trainNo}`,
    from: fromStationCode.toUpperCase(),
    to: toStationCode.toUpperCase(),
    quota: quota.toUpperCase(),
    fares: [
      { class: '1A', className: 'First AC', totalFare: 5335, breakup: { baseFare: 4412, gst: 228, cateringCharge: 560 } },
      { class: '2A', className: 'Second AC', totalFare: 4325, breakup: { baseFare: 2601, gst: 187, cateringCharge: 400 } },
      { class: '3A', className: 'Third AC', totalFare: 3165, breakup: { baseFare: 1820, gst: 132, cateringCharge: 320 } },
    ],
  };
}

export function getMockChartVacant({ trainNo = '12951', boardingStation = 'MMCT' }) {
  return {
    success: true,
    trainNumber: String(trainNo),
    trainName: SAMPLE_TRAINS[String(trainNo)]?.trainName || `Train ${trainNo}`,
    boardingStation: boardingStation.toUpperCase(),
    chartStatus: {
      isChartPrepared: true,
      phase: 'FIRST_CHART',
      message: 'Mock first reservation chart prepared.',
    },
    totalVacantBerths: 3,
    summaryByClass: { '3A': 2, '2A': 1 },
    vacantBerths: [
      { coach: 'B4', berthNo: 31, class: '3A', berthType: 'SL', from: boardingStation.toUpperCase(), to: 'KOTA' },
      { coach: 'B6', berthNo: 14, class: '3A', berthType: 'UB', from: boardingStation.toUpperCase(), to: 'NDLS' },
      { coach: 'A2', berthNo: 9, class: '2A', berthType: 'LB', from: 'BRC', to: 'NDLS' },
    ],
  };
}

export function getMockStationBoard({ stationCode = 'NDLS' }) {
  const code = stationCode.toUpperCase();
  return {
    success: true,
    stationCode: code,
    stationName: `${code} Junction (Mock)`,
    totalTrains: 3,
    trains: [
      {
        trainNo: '12951',
        trainName: 'NDLS TEJAS RAJ',
        route: 'MMCT-NDLS',
        trainType: 'RAJDHANI',
        platform: { number: '3', isProvisional: false },
        arrival: { scheduled: '08:32', actual: '08:37', delayMin: 5 },
      },
      {
        trainNo: '12002',
        trainName: 'BHOPAL SHATABDI',
        route: 'NDLS-RKMP',
        trainType: 'SHATABDI',
        platform: { number: '1', isProvisional: false },
        departure: { scheduled: '06:00', actual: '06:00', delayMin: 0 },
      },
      {
        trainNo: '12301',
        trainName: 'HWH NDLS RAJDHANI',
        route: 'HWH-NDLS',
        trainType: 'RAJDHANI',
        platform: { number: '16', isProvisional: true },
        arrival: { scheduled: '10:05', actual: '10:25', delayMin: 20 },
      },
    ],
  };
}

export function getMockPnr({ pnr = '2415678901' }) {
  return {
    success: true,
    data: {
      pnr: String(pnr),
      trainNumber: '12951',
      trainName: 'NDLS TEJAS RAJ',
      dateOfJourney: '20-12-2026',
      from: 'MMCT',
      to: 'NDLS',
      boardingPoint: 'MMCT',
      class: '3A',
      chartPrepared: false,
      passengers: [
        { number: 1, bookingStatus: 'WL 18', currentStatus: 'RAC 4', coach: null, berth: null },
        { number: 2, bookingStatus: 'WL 19', currentStatus: 'RAC 5', coach: null, berth: null },
      ],
    },
  };
}

const MOCK_STATIONS = [
  { code: 'SBC', name: 'KSR Bengaluru', state: 'Bangalore' },
  { code: 'BNC', name: 'Bengaluru Cant', state: 'Bangalore' },
  { code: 'SMVB', name: 'SMVT Bengaluru', state: 'Baiyappanahalli' },
  { code: 'YPR', name: 'Yesvantpur Jn', state: 'Bangalore' },
  { code: 'MAS', name: 'MGR Chennai Central', state: 'Chennai' },
  { code: 'MS', name: 'Chennai Egmore', state: 'Chennai' },
  { code: 'TBM', name: 'Tambaram', state: 'Chennai' },
  { code: 'MMCT', name: 'Mumbai Central', state: 'Mumbai' },
  { code: 'CSMT', name: 'Chhatrapati Shivaji Maharaj Term', state: 'Mumbai' },
  { code: 'NDLS', name: 'New Delhi', state: 'Delhi' },
  { code: 'NZM', name: 'Hazrat Nizamuddin', state: 'Delhi' },
  { code: 'SC', name: 'Secunderabad Jn', state: 'Hyderabad' },
  { code: 'HYB', name: 'Hyderabad Deccan', state: 'Hyderabad' },
  { code: 'TVC', name: 'Thiruvananthapuram Central', state: 'Kerala' },
  { code: 'ERS', name: 'Ernakulam Jn', state: 'Kochi' },
  { code: 'HWH', name: 'Howrah Jn', state: 'Kolkata' },
  { code: 'BZA', name: 'Vijayawada Jn', state: 'Andhra Pradesh' },
];

export function getMockStations(query = '') {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return MOCK_STATIONS.slice(0, 8);
  return MOCK_STATIONS.filter(
    (s) =>
      s.code.toLowerCase().includes(q) ||
      s.name.toLowerCase().includes(q) ||
      s.state.toLowerCase().includes(q)
  ).slice(0, 10);
}

function shiftDate(isoDate, days) {
  const parsed = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}
