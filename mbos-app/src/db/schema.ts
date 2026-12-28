/**
 * The local store.
 *
 * This is the database the UI reads. Not a cache in front of a server — the
 * store. Every screen queries SQLite and nothing awaits the network, which is
 * the whole architectural fact the app is built on: a salesman in a paint
 * market has no usable signal for hours, and an app that pauses for a request
 * is an app he stops using by eleven in the morning.
 *
 * Two kinds of table live here and they behave differently:
 *
 *   REFERENCE data (customers, products, timeline, config) is pulled from
 *   MahekOne and overwritten on each pull. It carries `lastSyncedAt` because a
 *   credit limit read from a four-hour-old cache is a different thing to one
 *   read a minute ago, and the screens that decide on it say which they have.
 *
 *   OWNED data (visits, orders, payments, everything the salesman creates) is
 *   authored here first and pushed. It carries a sync state and is never
 *   deleted by a sync — not when the server rejects it, not when it loses a
 *   conflict.
 */

/**
 * Every statement is idempotent, and migrations are applied in order by
 * `user_version`. A handset that has been offline across two releases must
 * arrive at the same schema as one that took every release in turn.
 */
export const MIGRATIONS: string[][] = [
  /* ---- v1 ------------------------------------------------------------- */
  [
    `PRAGMA journal_mode = WAL;`,
    `PRAGMA foreign_keys = ON;`,

    /* ---------------------------------------------------------- reference */

    `CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      contactPerson TEXT,
      phone TEXT,
      city TEXT,
      area TEXT,
      beat TEXT,
      territoryRegion TEXT,
      gstin TEXT,
      dealerCode TEXT,
      customerType TEXT,
      potential TEXT,
      gpsLat REAL,
      gpsLng REAL,
      gpsAccuracyM INTEGER,
      creditLimitPaise INTEGER,
      creditDays INTEGER,
      creditBlocked INTEGER NOT NULL DEFAULT 0,
      creditBlockReason TEXT,
      outstandingPaise INTEGER NOT NULL DEFAULT 0,
      submittedNotInvoicedPaise INTEGER NOT NULL DEFAULT 0,
      healthScore INTEGER,
      healthComponents TEXT,
      lastOrderDate TEXT,
      lastVisitDate TEXT,
      visitFrequencyDays INTEGER,
      cycleDays INTEGER,
      payBehaviour TEXT,
      status TEXT,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,
    `CREATE INDEX IF NOT EXISTS idx_customers_name ON customers(name);`,
    /* Customers with no coordinates have to be findable and countable — the
       brief requires surfacing them so the gap gets closed in the field. */
    `CREATE INDEX IF NOT EXISTS idx_customers_nogps ON customers(gpsLat) WHERE gpsLat IS NULL;`,

    `CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      rawName TEXT,
      formulation TEXT,
      brand TEXT,
      finishedGood TEXT,
      packSize TEXT,
      packing TEXT,
      cansPerBox INTEGER,
      millilitresPerCan INTEGER,
      sellingPricePaise INTEGER,
      minOrderCans INTEGER,
      active INTEGER NOT NULL DEFAULT 1,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,
    `CREATE INDEX IF NOT EXISTS idx_products_name ON products(name);`,

    /* A rate for this customer's price tag. Empty until a price source is
       confirmed — see `products.priceSource` in MahekOne's config. */
    `CREATE TABLE IF NOT EXISTS price_list (
      priceTag TEXT NOT NULL,
      productId TEXT NOT NULL,
      ratePaise INTEGER NOT NULL,
      PRIMARY KEY (priceTag, productId)
    );`,

    `CREATE TABLE IF NOT EXISTS schemes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      eligibility TEXT NOT NULL,
      benefit TEXT NOT NULL,
      validFrom TEXT,
      validTo TEXT
    );`,

    /* The shared stream. Both apps write it; a telecaller's call has to be
       visible to the salesman walking into the shop an hour later. */
    `CREATE TABLE IF NOT EXISTS timeline_events (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      eventType TEXT NOT NULL,
      sourceApp TEXT NOT NULL,
      sourceRecordId TEXT,
      occurredAt INTEGER NOT NULL,
      actor TEXT,
      summary TEXT NOT NULL,
      meta TEXT
    );`,
    `CREATE INDEX IF NOT EXISTS idx_timeline_cust ON timeline_events(customerId, occurredAt DESC);`,

    `CREATE TABLE IF NOT EXISTS config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,

    `CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );`,

    /* -------------------------------------------------------------- owned */

    /* Columns shared by every owned table, per the brief's universal rules:
       a client id, both clock readings, the device, and a sync state. */
    `CREATE TABLE IF NOT EXISTS visits (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      userId TEXT NOT NULL,
      checkInLat REAL, checkInLng REAL, checkInAccuracyM INTEGER, checkInAt INTEGER,
      checkOutLat REAL, checkOutLng REAL, checkOutAccuracyM INTEGER, checkOutAt INTEGER,
      durationSeconds INTEGER,
      outcome TEXT,
      notes TEXT,
      transcript TEXT,
      transcriptIsAi INTEGER NOT NULL DEFAULT 0,
      shopPhotoId TEXT,
      custPhotoId TEXT,
      voiceNoteId TEXT,
      linkedOrderId TEXT,
      linkedPaymentId TEXT,
      linkedComplaintId TEXT,
      linkedSampleId TEXT,
      nextFollowUpDate TEXT,
      journeyStopId TEXT,
      wasPlanned INTEGER NOT NULL DEFAULT 0,
      deviationReason TEXT,
      locationMismatch INTEGER NOT NULL DEFAULT 0,
      metresFromShop INTEGER,
      verified INTEGER NOT NULL DEFAULT 0,
      unverifiedReason TEXT,
      openEnded INTEGER NOT NULL DEFAULT 0,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,
    `CREATE INDEX IF NOT EXISTS idx_visits_cust ON visits(customerId, checkInAt DESC);`,

    `CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      userId TEXT NOT NULL,
      visitId TEXT,
      orderNumber TEXT,
      orderedAt INTEGER NOT NULL,
      deliveryDate TEXT,
      status TEXT NOT NULL DEFAULT 'submitted',
      paymentTermDays INTEGER,
      subtotalPaise INTEGER,
      discountPaise INTEGER,
      schemeDiscountPaise INTEGER,
      netTotalPaise INTEGER,
      valueUnavailable INTEGER NOT NULL DEFAULT 0,
      approvalId TEXT,
      cancelReason TEXT,
      erpRef TEXT,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,

    `CREATE TABLE IF NOT EXISTS order_lines (
      id TEXT PRIMARY KEY,
      orderId TEXT NOT NULL,
      productId TEXT NOT NULL,
      productName TEXT NOT NULL,
      cans INTEGER NOT NULL,
      boxes REAL,
      litres REAL,
      ratePaise INTEGER,
      discountPct REAL,
      schemeApplied TEXT,
      lineTotalPaise INTEGER
    );`,
    `CREATE INDEX IF NOT EXISTS idx_lines_order ON order_lines(orderId);`,

    `CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      userId TEXT NOT NULL,
      visitId TEXT,
      amountPaise INTEGER NOT NULL,
      mode TEXT NOT NULL,
      chequeNumber TEXT,
      bank TEXT,
      chequeDate TEXT,
      chequePhotoId TEXT,
      collectedAt INTEGER NOT NULL,
      receiptNumber TEXT,
      localReceiptRef TEXT NOT NULL,
      receiptSent INTEGER NOT NULL DEFAULT 0,
      receiptChannel TEXT,
      isAdvance INTEGER NOT NULL DEFAULT 0,
      billRefs TEXT,
      deposited INTEGER NOT NULL DEFAULT 0,
      depositedAt INTEGER,
      depositProofId TEXT,
      depositSlaDueAt INTEGER,
      bounced INTEGER NOT NULL DEFAULT 0,
      bouncedAt INTEGER,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,

    `CREATE TABLE IF NOT EXISTS attendance_days (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      day TEXT NOT NULL,
      checkInAt INTEGER, checkInLat REAL, checkInLng REAL, checkInAccuracyM INTEGER,
      checkInSelfieId TEXT,
      withinRadius INTEGER,
      fieldVisitOverride INTEGER NOT NULL DEFAULT 0,
      overrideReason TEXT,
      checkOutAt INTEGER, checkOutLat REAL, checkOutLng REAL,
      workedMinutes INTEGER,
      status TEXT,
      autoMarked INTEGER NOT NULL DEFAULT 0,
      regularizationId TEXT,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_att_day ON attendance_days(userId, day);`,

    `CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      assigneeId TEXT,
      assignerId TEXT,
      priority TEXT NOT NULL DEFAULT 'Normal',
      dueDate TEXT NOT NULL,
      customerId TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      completionNote TEXT,
      completionPhotoId TEXT,
      snoozeHistory TEXT,
      escalated INTEGER NOT NULL DEFAULT 0,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,

    `CREATE TABLE IF NOT EXISTS leads (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      company TEXT,
      mobile TEXT,
      city TEXT,
      source TEXT,
      estimatedPotentialPaise INTEGER,
      assigneeId TEXT,
      stage TEXT NOT NULL DEFAULT 'New',
      nextFollowUpDate TEXT,
      notes TEXT,
      convertedCustomerId TEXT,
      lostReason TEXT,
      archived INTEGER NOT NULL DEFAULT 0,
      lastActivityDate TEXT,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,

    `CREATE TABLE IF NOT EXISTS samples (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      productId TEXT,
      productName TEXT,
      cans INTEGER,
      reason TEXT,
      requestedAt INTEGER NOT NULL,
      approvalId TEXT,
      state TEXT NOT NULL DEFAULT 'Requested',
      deliveredAt INTEGER,
      deliveryPhotoId TEXT,
      trialOutcome TEXT,
      followUpDate TEXT,
      convertedOrderId TEXT,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,

    `CREATE TABLE IF NOT EXISTS complaints (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      visitId TEXT,
      category TEXT NOT NULL,
      description TEXT NOT NULL,
      photoIds TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,

    `CREATE TABLE IF NOT EXISTS expenses (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      spentOn TEXT NOT NULL,
      category TEXT NOT NULL,
      amountPaise INTEGER NOT NULL,
      billPhotoId TEXT,
      remarks TEXT,
      claimId TEXT,
      state TEXT NOT NULL DEFAULT 'Pending',
      approvedAmountPaise INTEGER,
      rejectionReason TEXT,
      tourId TEXT,
      rolledOverFrom TEXT,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,

    `CREATE TABLE IF NOT EXISTS leave_requests (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      kind TEXT NOT NULL,
      fromDate TEXT NOT NULL,
      toDate TEXT NOT NULL,
      halfDay TEXT,
      days REAL NOT NULL,
      reason TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'Pending',
      lossOfPay INTEGER NOT NULL DEFAULT 0,
      balanceSnapshot TEXT,
      approvalId TEXT,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,

    `CREATE TABLE IF NOT EXISTS leave_balances (
      kind TEXT PRIMARY KEY,
      entitled REAL NOT NULL,
      used REAL NOT NULL,
      available REAL NOT NULL,
      period TEXT,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,

    /*
     * His own month, as the office scored it.
     *
     * PURE REFERENCE, and one of the few tables here the handset can only
     * read: nothing on this phone may write a target or a score, which is the
     * same rule the office screens enforce and for the same reason — a
     * salesman who can edit what he is measured against is not being measured.
     *
     * `computedAt` is on the row and the screen prints it. The figures are a
     * cache the office rebuilds, so they are minutes to an hour old rather
     * than live, and a screen that implied otherwise would be read as live.
     */
    `CREATE TABLE IF NOT EXISTS performance (
      period TEXT PRIMARY KEY,
      revenueTargetPaise INTEGER,
      revenueActualPaise INTEGER,
      revenueAchievementBp INTEGER,
      volumeTargetMl INTEGER,
      volumeActualMl INTEGER,
      volumeAchievementBp INTEGER,
      mixAchievementBp INTEGER,
      newCustomerTarget INTEGER,
      newCustomerActual INTEGER,
      collectionTargetPaise INTEGER,
      collectionActualPaise INTEGER,
      activityTarget INTEGER,
      activityActual INTEGER,
      totalScoreBp INTEGER,
      rating TEXT,
      untargeted TEXT,
      unmatchedRevenuePaise INTEGER,
      categories TEXT,
      computedAt TEXT,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,

    `CREATE TABLE IF NOT EXISTS competitor_records (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      visitId TEXT,
      competitorName TEXT NOT NULL,
      ratePaise INTEGER,
      rateNote TEXT,
      creditTerms TEXT,
      delivery TEXT,
      strengths TEXT,
      weaknesses TEXT,
      capturedAt INTEGER NOT NULL,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,

    `CREATE TABLE IF NOT EXISTS journey_stops (
      id TEXT PRIMARY KEY,
      planDate TEXT NOT NULL,
      customerId TEXT NOT NULL,
      seq INTEGER NOT NULL,
      plannedAt TEXT,
      actualAt INTEGER,
      visitId TEXT,
      status TEXT NOT NULL DEFAULT 'planned',
      skipReason TEXT,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,
    `CREATE INDEX IF NOT EXISTS idx_stops_day ON journey_stops(planDate, seq);`,

    `CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      subjectType TEXT NOT NULL,
      subjectId TEXT NOT NULL,
      reason TEXT,
      requestedAt INTEGER NOT NULL,
      approverName TEXT,
      state TEXT NOT NULL DEFAULT 'pending',
      decidedAt INTEGER,
      decisionNote TEXT,
      approvedAmountPaise INTEGER,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,

    `CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'neutral',
      href TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      acknowledged INTEGER NOT NULL DEFAULT 0,
      readAt INTEGER,
      createdAt INTEGER NOT NULL
    );`,

    `CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      category TEXT,
      kind TEXT,
      sizeLabel TEXT,
      remoteRef TEXT,
      localUri TEXT,
      availableOffline INTEGER NOT NULL DEFAULT 0,
      expiresOn TEXT,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,

    `CREATE TABLE IF NOT EXISTS courses (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      category TEXT,
      kind TEXT,
      minutes INTEGER,
      mandatory INTEGER NOT NULL DEFAULT 0,
      deadline TEXT,
      completedAt INTEGER,
      quizScore INTEGER,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,

    /* --------------------------------------------------------- the outbox */

    /* Ordering is by dependency, not by creation time. An item whose
       dependencies are not yet `synced` is not eligible however old it is. */
    `CREATE TABLE IF NOT EXISTS sync_queue (
      id TEXT PRIMARY KEY,
      entityType TEXT NOT NULL,
      entityId TEXT NOT NULL,
      op TEXT NOT NULL,
      payload TEXT NOT NULL,
      dependsOn TEXT NOT NULL DEFAULT '[]',
      idempotencyKey TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      lastAttemptAt INTEGER,
      nextAttemptAt INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'queued',
      failureCode TEXT,
      failureReason TEXT,
      createdAt INTEGER NOT NULL
    );`,
    `CREATE INDEX IF NOT EXISTS idx_queue_ready ON sync_queue(state, nextAttemptAt);`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_idem ON sync_queue(idempotencyKey);`,

    /* Media is queued separately. 840 KB of shop photographs must never be
       the reason a payment sits unsent. */
    `CREATE TABLE IF NOT EXISTS media_queue (
      id TEXT PRIMARY KEY,
      parentType TEXT NOT NULL,
      parentId TEXT NOT NULL,
      kind TEXT NOT NULL,
      localUri TEXT NOT NULL,
      mimeType TEXT,
      bytes INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      nextAttemptAt INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'queued',
      remoteRef TEXT,
      failureReason TEXT,
      /* Audio is kept until its transcription is confirmed stored. Dropping it
         earlier loses the only copy of what the customer actually said. */
      transcriptionState TEXT,
      createdAt INTEGER NOT NULL
    );`,
    `CREATE INDEX IF NOT EXISTS idx_media_ready ON media_queue(state, nextAttemptAt);`,

    `CREATE TABLE IF NOT EXISTS conflict_log (
      id TEXT PRIMARY KEY,
      entityType TEXT NOT NULL,
      entityId TEXT NOT NULL,
      localVersion TEXT NOT NULL,
      serverVersion TEXT NOT NULL,
      resolution TEXT NOT NULL,
      reviewed INTEGER NOT NULL DEFAULT 0,
      createdAt INTEGER NOT NULL
    );`,
  ],

  /* ---- v2 · a working day is SESSIONS, not one pair of timestamps ------ */
  [
    /*
     * A salesman breaks for lunch, or goes home and comes out again for an
     * evening call. Holding one `checkInAt`/`checkOutAt` meant the second
     * check-in cleared the first check-out, and 9-to-1 plus 2-to-6 came out as
     * nine hours instead of eight — an hour of unworked time on a record that
     * feeds a payslip.
     *
     * `sessions` is the truth now: `[{ inAt, outAt }]`, oldest first, with at
     * most one open. `checkInAt` and `checkOutAt` stay as the first-in and
     * last-out of the day, because that is what the screens show and what the
     * office asks for, but nothing computes hours from them any more.
     */
    `ALTER TABLE attendance_days ADD COLUMN sessions TEXT NOT NULL DEFAULT '[]';`,

    /* Days recorded before this carry their single pair across, so nobody's
       existing history reads as zero hours after an update. */
    `UPDATE attendance_days
        SET sessions = json_array(json_object('inAt', checkInAt, 'outAt', checkOutAt))
      WHERE sessions = '[]' AND checkInAt IS NOT NULL;`,
  ],

  /* ---- v3 ------------------------------------------------------------- */
  [
    /*
     * A day is AGREED, not issued.
     *
     * The office proposes a city; this handset answers. Until now the only
     * thing that came down was a stop, and a stop exists only once a day is
     * already planned — so a month laid out in advance was invisible here, and
     * the first the salesman knew of a day was a route he had never been asked
     * about.
     *
     * `picked` is how many shops he has chosen. It is a count from the server
     * rather than a join on `journey_stops`, because a day can be agreed with
     * no stops yet and the difference between "none picked" and "not planned"
     * is the whole state machine.
     */
    `CREATE TABLE IF NOT EXISTS journey_days (
      id TEXT PRIMARY KEY,
      planDate TEXT NOT NULL,
      city TEXT,
      beat TEXT,
      dayState TEXT NOT NULL DEFAULT 'proposed',
      refusalReason TEXT,
      counterCity TEXT,
      proposedAt INTEGER,
      proposedBy TEXT,
      picked INTEGER NOT NULL DEFAULT 0,
      syncState TEXT NOT NULL DEFAULT 'synced',
      syncMessage TEXT,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,
    `CREATE INDEX IF NOT EXISTS idx_days_date ON journey_days(planDate);`,
  ],

  /* ---- v4 ------------------------------------------------------------- */
  [
    /*
     * The trail.
     *
     * Where somebody actually went, while they were working. Two fixes a day —
     * the check-in and each visit — is not a track, and a map drawn from them
     * would look like tracking without being it.
     *
     * It is NOT in the outbox, and that is the point. The outbox is
     * dependency-ordered and retries for ever, because a visit that never
     * arrives is a call nobody has a record of. A position is the opposite
     * kind of thing: one of a hundred, worth nothing on its own, and a
     * position lost is a slightly coarser line on a map. Retrying them through
     * the same machinery would put a hundred rows a day in front of the visit
     * behind them, on a 2G connection, for no gain.
     *
     * So they queue here, go up in batches, and are DELETED once acknowledged.
     * Sent-but-unacknowledged is the only state worth having.
     */
    `CREATE TABLE IF NOT EXISTS positions (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      accuracyM INTEGER,
      sentAt INTEGER
    );`,
    `CREATE INDEX IF NOT EXISTS idx_positions_at ON positions(at);`,
  ],

  /* ---- v5 ------------------------------------------------------------- */
  [
    /*
     * Where each thing was done.
     *
     * A SIBLING of the payload rather than a field inside it, and that is the
     * whole reason it is a column here instead: `idempotencyKey` is a hash of
     * the payload, so folding a position into it would make the same order
     * enqueued twice from two spots on a street into two orders. Where
     * somebody was standing is a fact about the act, not part of the record.
     */
    `ALTER TABLE sync_queue ADD COLUMN location TEXT;`,
  ],

  /* ---- v6 ------------------------------------------------------------- */
  [
    /*
     * Who we BILL for this shop, as opposed to who receives the goods.
     *
     * Two questions with different answers on a shop served through a
     * distributor, and the server has held both since `orders` grew a delivery
     * party. What was missing was anybody asking at the point of order — so
     * these two columns are what let the handset ask it offline.
     *
     * `thirdParty` is the mark: goods come here, the invoice does not.
     * `distributors` is a JSON array of who the invoice goes to instead, and
     * it is an ARRAY because a shop on a territory boundary is served by two;
     * storing one would make the other unrecordable, which is wrong for
     * exactly the shops that most need it recorded. The generic upsert already
     * writes whatever the server sends and already turns an array into JSON,
     * so nothing in `sync/pull.ts` had to learn about either of these — the
     * columns simply have to exist or the insert fails on an unknown column.
     *
     * Reference data, not permission. The billing party still has to be a
     * customer in this salesman's own book: that is whose credit limit, term
     * and outstanding decide whether the order can be taken. What this buys is
     * that the handset can SAY SO while he is standing in the shop, instead of
     * the order being refused at sync hours later with nothing explaining why.
     */
    /*
     * NOT added to the v1 CREATE beside this, deliberately. Every migration
     * runs in order on a fresh install too, so a column declared in both would
     * make v6 fail on a duplicate — `sync_queue.location` and
     * `attendance_days.sessions` are here for the same reason and neither is
     * in its own CREATE either. The v1 statements are the schema as it was,
     * not the schema as it is.
     */
    `ALTER TABLE customers ADD COLUMN thirdParty INTEGER NOT NULL DEFAULT 0;`,
    `ALTER TABLE customers ADD COLUMN distributors TEXT NOT NULL DEFAULT '[]';`,
    /*
     * Where the goods went, when that is not where the bill went.
     *
     * `customerId` on an order is who we INVOICE and stays the account every
     * figure is read from. This is the shop the lorry stops at. NULL means the
     * billing party received them, which is the ordinary case and what every
     * order taken before the form learned to ask means — so nothing had to be
     * rewritten and no stored order changed meaning.
     */
    `ALTER TABLE orders ADD COLUMN deliveryCustomerId TEXT;`,
  ],

  /* ---- v7 · a calendar the attendance engine can actually read ---------- */
  [
    /*
     * Why attendance ran `isWorkingDay: true` on every single day: there was
     * nothing here to say otherwise. The office has maintained a real holiday
     * calendar for a while — it just never reached the phone.
     *
     * `universal` is the server's own judgement, not this table's: a holiday
     * with a free-text `scope` ("Nagpur East and Nagpur West") cannot be
     * matched against a salesman's own territory on this side, so only a
     * `universal` row (the server sent `scope: null`) is safe for the
     * attendance engine to act on automatically. A scoped one is still stored
     * and still listed, it just does not flip a day to Weekly Off on its own.
     */
    `CREATE TABLE IF NOT EXISTS holidays (
      id TEXT PRIMARY KEY,
      onDate TEXT NOT NULL,
      name TEXT NOT NULL,
      scope TEXT,
      universal INTEGER NOT NULL DEFAULT 0,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,
    `CREATE INDEX IF NOT EXISTS holidays_date_idx ON holidays(onDate);`,
  ],

  /* ---- v8 · the join price_list was always missing ---------------------- */
  [
    /*
     * price_list is keyed on priceTag + productId — see `upsertPriceList` —
     * and until now no local column said which tag a given customer pays at.
     * The rate existed, the tag existed, and nothing joined them, so the
     * order form had a price list it could never actually look anything up
     * in.
     */
    `ALTER TABLE customers ADD COLUMN priceTag TEXT;`,
    /*
     * The server's own scheme row has always carried a description
     * (`schemeRows()` selects it) and this table never had anywhere to put
     * one — so the generic upsert in `sync/pull.ts` would have failed on
     * "no such column: description" the moment any scheme actually had one.
     * Nothing caught it before now because nothing had ever populated
     * `mbos_schemes` with a description to pull.
     */
    `ALTER TABLE schemes ADD COLUMN description TEXT;`,
  ],

  /* ---- v9 · a door onto mbos_tours, which had none ----------------------- */
  [
    /*
     * `mbos_tours` existed server-side with a real approval type
     * (`mbosApprovalTypeEnum` has carried "tour" since the enum was written)
     * and zero code anywhere ever created one. This is that door: asking to
     * work away from the usual beat for several days, the same shape as
     * `leave_requests` and gated by the same generic approval channel.
     */
    `CREATE TABLE IF NOT EXISTS tours (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      startDate TEXT NOT NULL,
      endDate TEXT NOT NULL,
      cities TEXT NOT NULL DEFAULT '[]',
      purpose TEXT,
      estimatedCostPaise INTEGER,
      notes TEXT,
      state TEXT NOT NULL DEFAULT 'Pending',
      decisionNote TEXT,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,
  ],

  /* ---- v10 · the salary channel the salary screen never had -------------- */
  [
    /*
     * `app/salary.tsx` used to render a fully invented payslip and was
     * rewritten to a stub admitting no channel carried real figures. This is
     * that channel arriving — same shape as `performance`, keyed by period,
     * replaced wholesale by the generic upsert on every pull.
     */
    `CREATE TABLE IF NOT EXISTS salary (
      period TEXT PRIMARY KEY,
      employeeCode TEXT,
      employeeStatus TEXT,
      netSalaryPaise INTEGER,
      conveyancePaise INTEGER,
      otherSalaryPaise INTEGER,
      pfEsicApplicable INTEGER,
      dateOfJoining TEXT,
      daysWorked INTEGER,
      daysOnLeave INTEGER,
      reimbursedPaise INTEGER,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,
  ],

  /* ---------------------------------------------------------- migration 5
   * Travel, the day, and the policy the day is priced against.
   *
   * `expense_policy` is ONE ROW — a whole policy as JSON, replaced wholesale
   * on every pull. It is not normalised into rules, and deliberately: the
   * engine takes a Policy object, the wire sends one, and a schema in between
   * would be a third vocabulary to keep in step with the other two. It is a
   * few kilobytes.
   * ------------------------------------------------------------------- */
  [
    `CREATE TABLE IF NOT EXISTS expense_days (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      day TEXT NOT NULL,
      departedAt INTEGER,
      returnedAt INTEGER,
      departedFromHometown INTEGER NOT NULL DEFAULT 1,
      destinationCity TEXT,
      arrivedAtDestinationAt INTEGER,
      overnight INTEGER NOT NULL DEFAULT 0,
      stayedInHotel INTEGER NOT NULL DEFAULT 0,
      openingOdometerKm INTEGER,
      closingOdometerKm INTEGER,
      odometerPhotoDemanded INTEGER NOT NULL DEFAULT 0,
      submittedAt INTEGER,
      lockedAt INTEGER,
      note TEXT,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,
    `CREATE UNIQUE INDEX IF NOT EXISTS expense_days_day ON expense_days (userId, day);`,

    `CREATE TABLE IF NOT EXISTS travel_legs (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      expenseDayId TEXT,
      day TEXT,
      modeKey TEXT NOT NULL,
      fromLabel TEXT,
      toLabel TEXT,
      fromLat REAL, fromLng REAL, toLat REAL, toLng REAL,
      startedAt INTEGER,
      endedAt INTEGER,
      purpose TEXT,
      customerId TEXT,
      visitId TEXT,
      manualMetres INTEGER,
      manualReason TEXT,
      odometerStartKm INTEGER,
      odometerEndKm INTEGER,
      odometerPhotoId TEXT,
      ticketAmountPaise INTEGER,
      ticketPhotoId TEXT,
      ticketReference TEXT,
      note TEXT,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,
    `CREATE INDEX IF NOT EXISTS travel_legs_day ON travel_legs (expenseDayId);`,

    /* Reference. Replaced by a pull, cleared on sign-out. */
    `CREATE TABLE IF NOT EXISTS travel_modes (
      key TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      sortOrder INTEGER NOT NULL DEFAULT 0,
      reimbursementKind TEXT NOT NULL,
      requiresOdometer INTEGER NOT NULL DEFAULT 0,
      requiresTicket INTEGER NOT NULL DEFAULT 0,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,

    `CREATE TABLE IF NOT EXISTS expense_policy (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      policyId TEXT NOT NULL,
      versionNo INTEGER NOT NULL,
      effectiveFrom TEXT NOT NULL,
      effectiveTo TEXT,
      grade TEXT,
      cityClass TEXT,
      rulesJson TEXT NOT NULL,
      sentencesJson TEXT NOT NULL,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,

    /* What the office questioned, so the handset can say why a day is waiting
       rather than leaving the salesman to guess. */
    `CREATE TABLE IF NOT EXISTS expense_exceptions (
      id TEXT PRIMARY KEY,
      expenseDayId TEXT,
      kind TEXT NOT NULL,
      severity TEXT NOT NULL,
      message TEXT NOT NULL,
      salesmanReason TEXT,
      resolution TEXT,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,

    /* The policy module's columns on the expense the salesman types. */
    `ALTER TABLE expenses ADD COLUMN kind TEXT;`,
    `ALTER TABLE expenses ADD COLUMN expenseDayId TEXT;`,
    `ALTER TABLE expenses ADD COLUMN eligiblePaise INTEGER;`,
    `ALTER TABLE expenses ADD COLUMN excessPaise INTEGER;`,
    `ALTER TABLE expenses ADD COLUMN vendorName TEXT;`,
    `ALTER TABLE expenses ADD COLUMN billNumber TEXT;`,
    `ALTER TABLE expenses ADD COLUMN exceptionReason TEXT;`,
  ],

  /* ---- v12 · a position is its reading, so a redelivery is not a new row -- */
  [
    /*
     * The trail queue had `id TEXT PRIMARY KEY` and nothing else unique, and
     * every id was a fresh UUID — so `INSERT OR IGNORE` had nothing to ignore
     * on. Android redelivers a batch of deferred locations whenever the task
     * does not complete, and each redelivery became a new row: production
     * carried 33,000 rows for 4,000 real fixes, one of them ninety-three times.
     *
     * The duplicates are collapsed FIRST — a unique index cannot be created
     * over a table that already violates it, and a migration that throws here
     * would strand the handset for ever. `MIN(rowid)` keeps the copy that
     * arrived first, which is the one already ordered against its neighbours.
     *
     * This is also what unblocks the phones already in the field. The queue
     * drains OLDEST FIRST, so a backlog of duplicates is precisely what stood
     * between a salesman's current position and the Live map — one handset was
     * thousands of rows behind, all of them copies of a previous evening.
     * Collapsing it on first launch means the next flush sends today, without
     * anybody being asked to do anything.
     */
    `DELETE FROM positions
      WHERE rowid NOT IN (SELECT MIN(rowid) FROM positions GROUP BY at, lat, lng);`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_positions_fix ON positions(at, lat, lng);`,
  ],

  /* ---- v12 · is this a shop or somebody we hope will become one? -------- */
  [
    /*
     * `kind` was on the wire from the first MBOS commit and had nowhere to
     * land, so it was dropped from the payload when the two sides were
     * reconciled. It is wanted now: this list holds LEADS as well as
     * customers — a lead reaches it through `owner_id` — and a card that does
     * not say which is which asks the salesman to remember, per row.
     */
    `ALTER TABLE customers ADD COLUMN kind TEXT;`,
  ],

  /* ---- v13 · what the office knows this shop bought and paid ------------ */
  [
    /*
     * THE RECORD'S HISTORY TABS WERE PLACEHOLDERS — "Next to build" — and the
     * obvious cheap fix was to render them off `timeline_events`, which already
     * syncs. Production says no: 10,874 orders against 61 order events, and
     * 18,414 receipts against 271 payment events. A tab built that way would
     * show one order to a salesman standing in a shop that has placed forty,
     * and be believed. Better a placeholder than a screen that lies.
     *
     * So the office's history gets its own channel and its own tables.
     *
     * NOT `orders` and `payments`. Those are OWNED — the salesman authors them,
     * they carry `syncState` and they feed the outbox — and a sync writing into
     * them would put the office's rows in the queue that sends his. These are
     * reference: read-only here, replaced by the pull, cleared on sign-out.
     */
    `CREATE TABLE IF NOT EXISTS customer_orders (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      orderedAt TEXT,
      status TEXT,
      valuePaise INTEGER,
      lines INTEGER,
      orderNo TEXT,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,
    `CREATE INDEX IF NOT EXISTS idx_customer_orders_cust
       ON customer_orders(customerId, orderedAt DESC);`,

    `CREATE TABLE IF NOT EXISTS customer_payments (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      receivedAt TEXT,
      amountPaise INTEGER,
      mode TEXT,
      reference TEXT,
      status TEXT,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,
    `CREATE INDEX IF NOT EXISTS idx_customer_payments_cust
       ON customer_payments(customerId, receivedAt DESC);`,
  ],

  /* ---- v14 · the column every accepted plan_day was written to ----------- */
  [
    /*
     * `setEntityState` writes `serverCreatedAt` on ACCEPT, for whatever table
     * the entity type maps to — and an accept always carries a
     * `serverReceivedAt`, so that branch is not the exception, it is the
     * ordinary path. Every other table in `ENTITY_TABLE` has the column.
     * `journey_days` did not, so agreeing a day threw
     * `no such column: serverCreatedAt` INSIDE the push loop: after the queue
     * row had been marked synced, before the rest of the batch had been read,
     * and before `applyPull` ran at all. The results behind it stayed
     * `syncing`, the whole delta was discarded, and the day itself was left
     * reading "waiting for signal" for ever with the answer already on the
     * server.
     *
     * Nothing writes a plan day's own `createdAt` — the office owns the row —
     * so this is only ever the office's acknowledgement, which is exactly what
     * the column means everywhere else.
     */
    `ALTER TABLE journey_days ADD COLUMN serverCreatedAt INTEGER;`,
    /*
     * WHICH shops were picked, as well as how many.
     *
     * `pickShops` writes the count and enqueues the ids, and `pickedFor` read
     * them back out of `journey_stops` — which the office mints, so they
     * arrive on the next pull and not before. Reopening the pick screen in
     * between showed nothing ticked at all, on a screen whose own comment
     * promises that reopening it is a correction rather than starting again.
     * Twelve shops chosen in a shop doorway, gone the moment somebody backed
     * out to check the date.
     *
     * The stops still WIN wherever they exist: this is what was asked for and
     * they are what the office issued, and the second is the one to walk.
     */
    `ALTER TABLE journey_days ADD COLUMN pickedIds TEXT;`,
  ],

  /* ---- v15 · the check-OUT selfie, which had nowhere to go ---------------- */
  [
    /*
     * Attendance took a photograph at one end of the day.
     *
     * `checkInSelfieId` has existed since v1 and there was no counterpart, so
     * a day proved somebody arrived and proved nothing about when they
     * stopped — which is the half that decides the hours. Both are mandatory
     * now and this is where the last one lands.
     *
     * The MIRROR, not the record. Every session in `sessions` carries its own
     * `inSelfieId` and `outSelfieId` — a day with two breaks is three arrivals
     * and three departures, and each of the six is photographed — and these
     * two columns hold the first in and the last out, exactly as `checkInAt`
     * and `checkOutAt` already do beside them. Screens read the mirrors;
     * anybody auditing a session reads the list.
     */
    `ALTER TABLE attendance_days ADD COLUMN checkOutSelfieId TEXT;`,
  ],

  /* ---- v16 · a lead has a place, and somebody running it ----------------- */
  [
    /*
     * THE SERVER HAS BEEN SENDING THESE ALL ALONG.
     *
     * `openLeads` selects `gps_lat` and `gps_lng` on every bootstrap and every
     * delta, and this table had nowhere to put them — so `upsert` dropped both
     * columns on arrival, silently, exactly as it is designed to. That is the
     * right trade in general: a field the screens cannot read costs nothing,
     * and refusing the row would cost the book. Here it cost the one thing a
     * lead map is made of. Every lead this handset holds has a coordinate on
     * the server and none on the phone.
     *
     * Nothing else had to change for these to start landing. The generic
     * upsert writes whatever it recognises; recognising it is the whole fix.
     */
    `ALTER TABLE leads ADD COLUMN gpsLat REAL;`,
    `ALTER TABLE leads ADD COLUMN gpsLng REAL;`,
    /*
     * Who is running the conversion, once a lead is qualified.
     *
     * The salesman keeps the lead — it is still his to visit and it stays in
     * his book — so this is read as information rather than as ownership. It
     * is here so the card can say WHO to ring about a commercial question,
     * offline, which is the only moment the answer is worth anything.
     */
    `ALTER TABLE leads ADD COLUMN leadManagerId TEXT;`,
    `ALTER TABLE leads ADD COLUMN leadManagerName TEXT;`,
  ],

  /* ---- v17 · what the salesman actually learns in the shop --------------- */
  [
    /*
     * §A and §C of the brief. The form asked for a name, a company, a mobile,
     * a town and a guess at the money; these are the nine other things a
     * salesman finds out while he is standing there, and had nowhere to write.
     *
     * `monthlyVolumeLitres` is LITRES and not cans, which is the one place
     * this app departs from "a quantity is cans". There is no SKU at capture —
     * a prospect says "about two hundred litres a month" before anybody knows
     * what pack they will buy it in — so cans would be a unit nobody has
     * agreed the size of.
     */
    `ALTER TABLE leads ADD COLUMN address TEXT;`,
    `ALTER TABLE leads ADD COLUMN customerType TEXT;`,
    `ALTER TABLE leads ADD COLUMN gstin TEXT;`,
    `ALTER TABLE leads ADD COLUMN requirement TEXT;`,
    `ALTER TABLE leads ADD COLUMN monthlyVolumeLitres INTEGER;`,
    `ALTER TABLE leads ADD COLUMN decisionMaker TEXT;`,
    /*
     * The shop front. An `attachments` id, never a path — the file goes up the
     * media queue AFTER this row, exactly like a visit's shop photo, so this
     * names a file whose bytes may still be on the phone.
     */
    `ALTER TABLE leads ADD COLUMN shopPhotoId TEXT;`,
    /*
     * A competitor, captured at the lead rather than only on a visit.
     *
     * The office holds this properly in `mbos_competitor_records`, with a
     * price, credit days, strengths and weaknesses. Asking for all of that
     * outside a shop with the customer waiting is how none of it gets typed —
     * so the lead form asks the one question worth asking cold, and the visit
     * form asks the rest.
     */
    `ALTER TABLE leads ADD COLUMN competitorName TEXT;`,
  ],

  /* ---- v18 · a Suspect cannot be visited for ever ----------------------- */
  [
    /*
     * How many times anybody has stood in this shop, as the server counts it.
     *
     * Not derived on the handset: this phone holds only the visits IT authored
     * — there is no visits channel on the pull — so after a reinstall, or for a
     * lead somebody else has been to, a local count would read zero and the cap
     * would never fire. The office counts, the handset adds whatever it has not
     * managed to send yet, and that sum is the honest answer offline.
     */
    `ALTER TABLE leads ADD COLUMN visitCount INTEGER NOT NULL DEFAULT 0;`,
    /*
     * Why a held or stuck lead is not moving. One column for two questions
     * that are the same question — see `customers.lead_hold_reason`.
     */
    `ALTER TABLE leads ADD COLUMN holdReason TEXT;`,
  ],

  /* ---- v19 · the validation call, and the script it is made from -------- */
  [
    /*
     * §E. Its own table rather than columns on `leads`, for the reason the
     * server gives at length: what the salesman was told and what the office
     * was told on the phone are two readings of one shop, and the difference
     * between them is the only thing this call produces that nothing else
     * could. Writing the second over the first destroys exactly that.
     */
    `CREATE TABLE IF NOT EXISTS lead_validations (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      calledAt INTEGER NOT NULL,
      reached INTEGER NOT NULL DEFAULT 1,
      productFeedback TEXT,
      qualityFeedback TEXT,
      dispatchFeedback TEXT,
      salesmanFeedback TEXT,
      confirmedRequirement TEXT,
      confirmedMonthlyVolumeLitres INTEGER,
      confirmedCompetitor TEXT,
      confirmedPotentialPaise INTEGER,
      verdict TEXT NOT NULL DEFAULT 'pending',
      verdictReason TEXT,
      notes TEXT,
      taskId TEXT,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,
    `CREATE INDEX IF NOT EXISTS idx_lead_val_cust ON lead_validations(customerId, calledAt DESC);`,
    /*
     * WHY a task exists, which the handset had no way to know.
     *
     * The server has sent `sourceType`/`sourceId` on every task since the
     * rejected-order rule was written, and `upsertTasks` — a hand-rolled
     * handler that types its columns out — never read them, so they were
     * dropped in silence. Harmless while every task was just a line of text;
     * not harmless now, because a validation call and a requirement visit are
     * tasks that have to OPEN something, and a task list with no idea what kind
     * of work a row is can only ever show its title.
     */
    `ALTER TABLE tasks ADD COLUMN sourceType TEXT;`,
    `ALTER TABLE tasks ADD COLUMN sourceId TEXT;`,
  ],

  /* ---- v20 · a sample, from the lorry to the verdict -------------------- */
  [
    /*
     * §I, §J and §K. Three dates rather than one, because they are three
     * assertions by three different parties and no two are the same fact:
     * `dispatchedAt` is us saying it went, `deliveredAt` is the carrier or our
     * own man saying it arrived, and `receivedAt` is the SHOP saying it is in
     * their hands. §J turns entirely on the third — "sample received Yes/No; if
     * No the follow-up remains pending" — and it is never defaulted from the
     * second, because a default would quietly assert something nobody asked
     * the customer.
     *
     * It is the same discipline `payment_receipts` keeps for money, one module
     * over.
     */
    `ALTER TABLE samples ADD COLUMN dispatchedAt INTEGER;`,
    `ALTER TABLE samples ADD COLUMN courierName TEXT;`,
    `ALTER TABLE samples ADD COLUMN trackingNumber TEXT;`,
    `ALTER TABLE samples ADD COLUMN receivedAt INTEGER;`,
    /* The gap between these two IS the review window. A trial started and never
       finished is the commonest way a sample goes quiet, and it is invisible
       where the only column is an outcome. */
    `ALTER TABLE samples ADD COLUMN trialStartedAt INTEGER;`,
    `ALTER TABLE samples ADD COLUMN trialCompletedAt INTEGER;`,
    `ALTER TABLE samples ADD COLUMN satisfaction TEXT;`,
    `ALTER TABLE samples ADD COLUMN additionalRequirement TEXT;`,
    `ALTER TABLE samples ADD COLUMN rejectionReason TEXT;`,
  ],

  /*
   * v(next) — B3-16. The retention BAND, beside the score that was already
   * here.
   *
   * Two models and four renderings of them, two of which used the same two
   * words for different questions: the salesman's list called a customer
   * "At risk" below a SCORE of 40, and the owner's report called one "At
   * risk" at 1.25 CYCLES overdue. A manager and an owner could read the same
   * phrase about one shop on one afternoon and mean different things.
   *
   * The band is the retention answer and owns that phrase now; the score
   * keeps its number and says what it is actually docking. Computed on the
   * SERVER like the score beside it — a phone deriving its own would derive
   * it from a book hours old, and two salesmen in one shop would disagree.
   *
   * Null is a real answer: the customer has never ordered, so they have not
   * stopped buying — they have not started.
   */
  [
    `ALTER TABLE customers ADD COLUMN healthBand TEXT;`,
  ],

  /* ---- v(next) · WHAT THE MONEY IS AGAINST ------------------------------ */
  [
    /*
     * B3-14 §O. The open bills behind `customers.outstandingPaise`.
     *
     * The handset has always carried that ONE number, so a salesman could tell
     * a shop it owed 47,000 and not which invoices that was. And
     * `collectPayment` has always taken a `billRefs` argument that reaches the
     * server as `billIds` — which `handlePayment` validates and allocates in
     * `settle` mode — but no screen ever filled it. So every rupee collected in
     * the field spread OLDEST FIRST, including from the customer standing there
     * paying against the invoice in his hand.
     *
     * Read-only, like `customer_orders` and `customer_payments` beside it: the
     * office's ledger as it stands, never something this app writes back. The
     * salesman's own collection is still a `payments` row in the outbox, and it
     * is still `reported` until accounts find the money in the bank.
     *
     * `paymentPosition` rides along because a balance here is not always a
     * debt: on an `unstated` bill it is the full amount purely because nobody
     * has recorded anything against it either way, and `recomputeOutstanding`
     * keeps it out of the figure above. Drawing it as money owed would be the
     * imported-book mistake arriving on a phone.
     */
    `CREATE TABLE IF NOT EXISTS customer_bills (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      billNo TEXT,
      billDate TEXT,
      dueDate TEXT,
      amountPaise INTEGER,
      paidPaise INTEGER,
      balancePaise INTEGER,
      overdueDays INTEGER,
      disputed INTEGER NOT NULL DEFAULT 0,
      paymentPosition TEXT,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,
    /* Oldest first within a customer: the order they are chased in, and the
       order the automatic spread would settle them in. */
    `CREATE INDEX IF NOT EXISTS idx_customer_bills_cust
       ON customer_bills(customerId, billDate ASC);`,
  ],

  /*
   * v(next) — a day he started himself.
   *
   * The pull sends this for every day now, so the column has to exist or the
   * generic upsert throws on an unknown column and takes the WHOLE pull down
   * with it — customers, products, the price list, all of it. That is the one
   * failure this schema can produce on its own, and the test at the top of
   * `src/lib/mbos-wire.test.ts` is what catches it before an APK carries it.
   *
   * 0 for every day that already exists, which is all of them: until now the
   * office proposed every day there was.
   */
  [
    `ALTER TABLE journey_days ADD COLUMN selfPlanned INTEGER NOT NULL DEFAULT 0;`,
  ],

  /*
   * v(next) — a lead's locality, which the office has had all along.
   *
   * `openLeads` has selected `c.area` since leads existed and this table
   * has never had a column to put it in, so every lead on every handset
   * showed a city and no locality — while the customer beside it showed
   * both, from the same two fields, because `customers` has the column.
   *
   * It is the same shape as the coordinates four blocks up, and it
   * survived the fix for those: a hand-rolled handler cannot throw on a
   * field it does not know, so the server sending one nobody reads is
   * silent at both ends. That direction is checked now — see
   * `a hand-rolled handler drops nothing the server sends` in
   * `src/lib/mbos-wire.test.ts`, which is what found this one.
   */
  [
    `ALTER TABLE leads ADD COLUMN area TEXT;`,
  ],

  /* ---- v26 · the lead funnel ------------------------------------------- */
  [
    /*
     * THE LADDER, ON THE PHONE.
     *
     * A lead used to be six words in one column. It is now a rung on one of
     * three ladders, eight mandatory answers, a checklist of twelve or thirty,
     * a next action nobody may leave empty, and a decision about whether the
     * shop is worth pursuing at all — and every one of those has to be
     * answerable standing outside the shop with no signal, which is why they
     * are columns here rather than questions asked of a server.
     *
     * `funnelStage` is a SECOND column beside `stage` rather than a
     * replacement for it. `stage` holds this app's own six words, which the
     * filter chips select on, the badge colours key off and `leadAlert` reads;
     * `funnelStage` holds the specification's rung. Overwriting `stage` with
     * `sample_review` would put a lead on no chip at all — findable nowhere,
     * which is worse than filed a rung early. They are kept in step by
     * `bandOf()`, in one place, so the two can never disagree about one lead.
     *
     * IT IS v26 AND NOT v13. This block was written as v13 on its own branch
     * while main shipped thirteen migrations of its own, and a version number
     * is not a label — it is what a phone has already run. A handset carrying
     * main's v13 must never be handed a different one, so this appends after
     * everything main landed rather than taking a number that is spoken for.
     * The columns main's own blocks already add are dropped from the list
     * below for the same reason: a second ALTER of one column throws, and a
     * migration that throws strands the handset.
     */
    `ALTER TABLE leads ADD COLUMN salesType TEXT;`,
    `ALTER TABLE leads ADD COLUMN funnelStage TEXT;`,
    `ALTER TABLE leads ADD COLUMN stageSince TEXT;`,

    /* §6 — the eight a Suspect owes before it may be a Prospect. Columns
       — less `customerType`, `decisionMaker` and `gstin`, which the capture
       form's own block already added under exactly those names. Columns
       rather than checklist ticks, because the gate reads real values: a tick
       beside an empty field is exactly what the gate engine exists to stop. */
    `ALTER TABLE leads ADD COLUMN monthlyLitres INTEGER;`,
    `ALTER TABLE leads ADD COLUMN competitor TEXT;`,
    `ALTER TABLE leads ADD COLUMN requiredProductId TEXT;`,
    `ALTER TABLE leads ADD COLUMN requiredProductName TEXT;`,
    `ALTER TABLE leads ADD COLUMN contactPerson TEXT;`,
    `ALTER TABLE leads ADD COLUMN creditDaysWanted INTEGER;`,
    `ALTER TABLE leads ADD COLUMN application TEXT;`,
    `ALTER TABLE leads ADD COLUMN prospectReasonCode TEXT;`,

    /* §9 §11 — the checklist's answers, keyed by condition id. One JSON
       column rather than fifty-five, for the same reason the server keeps one
       jsonb: the only reader is the gate engine, which takes the whole set. */
    `ALTER TABLE leads ADD COLUMN qualification TEXT NOT NULL DEFAULT '{}';`,
    `ALTER TABLE leads ADD COLUMN distributorProfile TEXT NOT NULL DEFAULT '{}';`,

    /* §24 — an active lead may not sit with nothing owed by anybody. A date
       alone is what this had, and a date alone is how a lead sits for six
       weeks with everybody assuming somebody else has it. */
    `ALTER TABLE leads ADD COLUMN nextAction TEXT;`,
    `ALTER TABLE leads ADD COLUMN nextActionDate TEXT;`,
    `ALTER TABLE leads ADD COLUMN nextActionOwnerId TEXT;`,
    `ALTER TABLE leads ADD COLUMN nextActionOutcome TEXT;`,

    /* §4 — the answer, not the count. How many visits a suspect has had is
       counted from `visits`, because a column would drift the first time one
       arrived late from another handset. */
    `ALTER TABLE leads ADD COLUMN suspectDecidedAt INTEGER;`,
    `ALTER TABLE leads ADD COLUMN suspectIsProspect INTEGER;`,
    `ALTER TABLE leads ADD COLUMN suspectReasonCode TEXT;`,

    /* §8 — the manager's verification call, which is his and never the
       salesman's. Held here only so the gate can read it offline. */
    `ALTER TABLE leads ADD COLUMN verifiedAt INTEGER;`,

    /* §23 — who bills this shop, and who at the distributor calls on it.
       `distributorSalesmanName` is the seat where the person holding it has no
       MahekOne login, exactly as `sales_manager_person_name` is in the CRM. */
    `ALTER TABLE leads ADD COLUMN thirdParty INTEGER NOT NULL DEFAULT 0;`,
    `ALTER TABLE leads ADD COLUMN distributorCustomerId TEXT;`,
    `ALTER TABLE leads ADD COLUMN distributorName TEXT;`,
    `ALTER TABLE leads ADD COLUMN distributorSalesmanId TEXT;`,
    `ALTER TABLE leads ADD COLUMN distributorSalesmanName TEXT;`,

    /* §18 — what the customer said when somebody asked for the order. */
    `ALTER TABLE leads ADD COLUMN expectedOrderDate TEXT;`,
    `ALTER TABLE leads ADD COLUMN expectedOrderValuePaise INTEGER;`,

    /* §26 — the free-text box becomes a code. "Good potential" was the answer
       to every open question ever asked, and it can be counted by nobody. */
    `ALTER TABLE leads ADD COLUMN lostReasonCode TEXT;`,

    /*
     * §25 — a lead's history, which was one string.
     *
     * `lead_notes` is a JSON list of sentences and nothing else: it cannot say
     * that the stage moved, that a sample went out, that the manager verified
     * the customer, or who did any of it. A timeline is what somebody reads
     * before ringing a shop they have not been to in a month, and rebuilding
     * one from a paragraph is not possible. Local, appended, never edited —
     * the office keeps its own and the two are joined by `leadId`.
     */
    `CREATE TABLE IF NOT EXISTS lead_events (
      id TEXT PRIMARY KEY,
      leadId TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail TEXT,
      fromStage TEXT,
      toStage TEXT,
      actor TEXT,
      occurredAt INTEGER NOT NULL
    );`,
    `CREATE INDEX IF NOT EXISTS idx_lead_events_lead ON lead_events(leadId, occurredAt DESC);`,

    /*
     * §15 — the sample's own lifecycle, which the wire did not carry.
     *
     * `state` already existed as one derived word; these are the dates behind
     * it, so every step has a name and a time against it rather than being
     * inferred from whichever timestamp happened to be set. `localSampleState`
     * goes on deriving the word for a sample the office sent down; a sample
     * this handset moved sets it directly.
     *
     * `dispatchedAt`, `courierName` and `trialCompletedAt` are NOT here: the
     * dispatch block already added all three. `courierDocket` sits beside
     * `trackingNumber` and `receivedConfirmedAt` beside `receivedAt` rather
     * than replacing either, because two flows write them — the requests
     * screen and the lead's own sample screen — and a column renamed out
     * from under one of them is a screen that silently stops recording.
     */
    `ALTER TABLE samples ADD COLUMN leadId TEXT;`,
    `ALTER TABLE samples ADD COLUMN reasonCode TEXT;`,
    `ALTER TABLE samples ADD COLUMN application TEXT;`,
    `ALTER TABLE samples ADD COLUMN approvedAt INTEGER;`,
    `ALTER TABLE samples ADD COLUMN courierDocket TEXT;`,
    `ALTER TABLE samples ADD COLUMN expectedDeliveryDate TEXT;`,
    `ALTER TABLE samples ADD COLUMN receivedConfirmedAt INTEGER;`,
    `ALTER TABLE samples ADD COLUMN reviewedAt INTEGER;`,
    `ALTER TABLE samples ADD COLUMN cancelledAt INTEGER;`,
    `ALTER TABLE samples ADD COLUMN cancelReason TEXT;`,

    /*
     * §16 — the seven-part review, as a row rather than a paragraph.
     *
     * `feedbackNotes` on the sample is one free-text field, and what a trial
     * is asked is seven separate questions — six named and one open. Folded
     * into one string, "quality fine, dries slow, dearer than Asian" cannot be
     * read back as three answers, and the six named ones are exactly what the
     * negotiation call needs one at a time.
     *
     * One row per sample, keyed on the sample, because a second review of the
     * same trial is a correction of the first and not a second opinion.
     */
    `CREATE TABLE IF NOT EXISTS sample_feedback (
      id TEXT PRIMARY KEY,
      sampleId TEXT NOT NULL UNIQUE,
      customerId TEXT NOT NULL,
      quality TEXT,
      performance TEXT,
      application TEXT,
      drying TEXT,
      competitorComparison TEXT,
      priceFeedback TEXT,
      otherComments TEXT,
      trialOutcome TEXT,
      photoId TEXT,
      recordedAt INTEGER NOT NULL,
      clientCreatedAt INTEGER NOT NULL,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,
  ],
  /* ---- v27 · the meter at both ends of a journey ------------------------- */
  [
    /*
     * A LEG OPENED WHEN HE SETS OFF AND CLOSED WHEN HE ARRIVES.
     *
     * `travel_legs` has held both odometer readings since the module shipped
     * and exactly one photograph beside them, which was right for the screen
     * it was built for: `/travel` is an after-the-fact day log, so the two
     * readings are typed together from memory and one picture of the meter as
     * it stands is all there is to take.
     *
     * It stops being right the moment the readings are taken when they
     * actually happen. Two numbers half an hour apart cannot share a
     * photograph, and the one that would be missing is the DEPARTURE — the
     * reading nobody can go back and check, because by then the meter has
     * moved. `odometerPhotoId` keeps its meaning as the reading at the start;
     * this is its counterpart.
     */
    `ALTER TABLE travel_legs ADD COLUMN odometerEndPhotoId TEXT;`,
    /*
     * WHERE THE LEG CAME FROM, which decides what may be demanded of it.
     *
     * A `day_log` leg is typed on `/travel` once the journey is over: the
     * photograph is optional and always will be, because refusing to record a
     * journey that already happened only means nobody finds out. A `visit` leg
     * is opened as he presses Start visit and closed as he says he has
     * arrived, so the app is present at both ends and CAN insist on the meter
     * being photographed with the reading typed against it.
     *
     * Defaulted, so every leg already on a handset keeps exactly the meaning
     * it had and adding this moves nothing.
     */
    `ALTER TABLE travel_legs ADD COLUMN origin TEXT NOT NULL DEFAULT 'day_log';`,
    /*
     * The one still running. A partial index rather than a scan, because the
     * journey screen, the visit screen and the app's own resume all ask this
     * question and the answer has to be instant — it is what tells the app it
     * is mid-journey after Android has reaped it on the road.
     */
    `CREATE INDEX IF NOT EXISTS travel_legs_open
       ON travel_legs (userId) WHERE endedAt IS NULL;`,
  ],

  /* ---- v28 · the check-in is refused, and the way past it is recorded ----- */
  [
    /*
     * A CHECK-IN MEASURABLY OUTSIDE THE RADIUS IS NOW REFUSED, and this is the
     * one way past it: he says in writing that he is in the shop and the book
     * has it in the wrong place.
     *
     * Stored locally as well as sent, like every other field on a visit: the
     * row is written before it is queued, the phone is routinely reaped on the
     * road, and an override held only in the payload would be gone from the
     * record this handset keeps of his own day.
     */
    `ALTER TABLE visits ADD COLUMN checkInOverrideReason TEXT;`,
    /*
     * "The pin is wrong — move it to where I stood." A request and never a
     * write: the handset can already move a pin through `customer_update`, so
     * an override that moved it directly would mean one override put the pin
     * wherever he was standing and the radius never refused him again.
     */
    `ALTER TABLE visits ADD COLUMN pinCorrectionRequested INTEGER NOT NULL DEFAULT 0;`,
  ],

  /*
   * v(next) — THE STATEMENT. What was billed, what was on it, and what came in.
   *
   * `customer_bills` has carried the OPEN bills since the collections screen
   * needed something to allocate a payment against, and that is all it carried:
   * 410 rows of the 10,815 on this book. So a salesman asked "what did you bill
   * us in July" — which is most of what he is asked, standing at a counter with
   * a shopkeeper holding a file — had it on no screen he could reach.
   *
   * Three columns rather than three tables. `status` says which kind of bill it
   * is now that settled ones arrive too; `lines` is what was ON it, as JSON
   * text; `lineCount` is that list's length, so a card can say "4 items"
   * without every row being parsed to draw a list.
   *
   * THE LINES RIDE ON THE BILL rather than in a table of their own, and that is
   * the whole reason this is three columns of migration instead of thirty. A
   * bill's lines do not change after it is raised — nobody re-invoices a
   * delivered order — so there is no second cursor to keep, no second upsert to
   * order correctly, and no moment where a bill has arrived and what was on it
   * has not. A separate table would buy queryability this app has no question
   * for: nothing here asks "which shops bought thinner in July", because that
   * is a report and reports are the office's.
   */
  [
    `ALTER TABLE customer_bills ADD COLUMN status TEXT;`,
    `ALTER TABLE customer_bills ADD COLUMN lines TEXT;`,
    `ALTER TABLE customer_bills ADD COLUMN lineCount INTEGER;`,
  ],

  /* ---- v30 · the vehicle is a fact about the SESSION, not about the stop --- */
  [
    /*
     * WHERE A MODE IS OFFERED. `day` | `leg` | `both`.
     *
     * It was asked at every stop and got the same answer all day: a man on his
     * own bike answered "own bike" eleven times and photographed the meter
     * twenty-two times for one ride he never got off. The vehicle belongs to
     * the session — he punches in on it and punches out on it — and only
     * public transport genuinely changes leg to leg, which is why that one
     * alone goes on asking.
     *
     * DEFAULT 'leg', so a handset that has not pulled since keeps offering
     * every mode exactly where it offered it. The scopes arrive with the rows.
     */
    `ALTER TABLE travel_modes ADD COLUMN scope TEXT NOT NULL DEFAULT 'leg';`,
    /*
     * A leg that is a record of movement and not a second claim.
     *
     * On an own-vehicle session the money comes from the session leg's meter
     * pair. The visits still open legs — the arrival gate and the navigation
     * hang off one — and pricing those too would pay per-km twice over one
     * ride, on the meter and again on the trail. The reason rides on the row,
     * because an exclusion nobody can read off the record is how an expense
     * argument becomes unanswerable.
     */
    `ALTER TABLE travel_legs ADD COLUMN claimExcluded INTEGER NOT NULL DEFAULT 0;`,
    `ALTER TABLE travel_legs ADD COLUMN claimExcludedReason TEXT;`,
    /*
     * The session he is punched in on, if he is on one. Partial, like the open
     * leg beside it: this is asked on every launch and at every punch-out, and
     * it is what closes the right punch-in after Android has reaped the app.
     */
    `CREATE INDEX IF NOT EXISTS travel_legs_open_session
       ON travel_legs (userId) WHERE origin = 'session' AND endedAt IS NULL;`,
  ],

  /* ---- v31 · what collection and activity are a SHARE OF ---------------- */
  [
    /*
     * Two of the six components are a numerator over a base: collection of
     * what was already overdue when the month opened, activity of the tasks
     * that fell due in it. The phone had the numerator and the implied target
     * and never the base, so it drew "₹2.4L · 73%" with no way to say 73% of
     * what — and the office screens had exactly the same hole until now.
     *
     * Nullable on purpose. A row pulled before the office started sending
     * these carries no base, and 0 is not the same answer: zero is the claim
     * that nothing was overdue, which is a statement about somebody's month.
     * The screen says "not recorded" rather than inventing one.
     */
    `ALTER TABLE performance ADD COLUMN collectionBasePaise INTEGER;`,
    `ALTER TABLE performance ADD COLUMN activityAssigned INTEGER;`,
  ],

  /* ---- v32 · the GST is somebody else's answer, and it had to reach here --- */
  [
    /*
     * THE ONE FACT THE GATE READ AND THE PHONE NEVER HELD.
     *
     * `lead-gates.ts` answers §11.6 with `has(i.gstin) && i.gstVerified ===
     * true` — the number somebody wrote down AND somebody else saying they
     * checked it, which is the whole point of the column: on the web,
     * `validateGstin` exists precisely so the salesman who collected the
     * number is not the man who certifies it. That column is on `customers`
     * and was on no wire and in no table here, so `i.gstVerified` was
     * `undefined` on every handset, `undefined === true` is false, and a shop
     * lead could NEVER reach Sample/Trial from the phone. The refusal read
     * "Get their GST number — the back office checks it" for ever, over a
     * number the salesman had already typed and the office had already
     * verified. Nothing failed, nothing logged: the gate was working exactly
     * as written against a fact that never arrived.
     *
     * PULL-ONLY, and that is the point rather than an omission. Nothing on
     * this handset writes it and the office's inbound lead schema does not
     * name it, so a payload claiming it is stripped without a word. A control
     * here that set it would hand the certification back to the man collecting
     * the number, which is the arrangement this column exists to end.
     *
     * NULLABLE and not `NOT NULL DEFAULT 0`, because null is a real answer:
     * this phone has not heard from the office about this lead yet. The gate
     * reads all three the same way — only an explicit true opens it — so the
     * distinction costs nothing there and keeps a screen from saying "not
     * verified" about a lead nobody has sent us an answer on.
     */
    `ALTER TABLE leads ADD COLUMN gstVerified INTEGER;`,
  ],

  /* ---- v33 · the facts the gates read, which never once reached a phone ---- */
  [
    /*
     * EVERY RUNG ABOVE NEGOTIATION WAS STRUCTURALLY UNREACHABLE FROM A HANDSET,
     * and these columns are the whole of why.
     *
     * `engines/funnel/lead-gates.ts` is a byte-for-byte copy of the server's,
     * so this phone has known all twenty-three rungs and every condition on
     * them since the funnel shipped. What it has never held is the FACTS those
     * conditions read. `countingOrderCount` was `undefined`, `undefined >= 1`
     * is false, and First order refused itself in the words "There is no order
     * on this account yet" — on a shop that had ordered three times, with the
     * office's own screen showing the rung open. Nothing failed at either end:
     * the gate was working exactly as written against facts that never
     * arrived, which is the same shape as `gstVerified` one block above and as
     * every other bug on this wire.
     *
     * They arrive in the SAME change that adds them to `openLeads` and to
     * `upsertLeads`, never ahead of either. A column the server sends that this
     * table has nowhere to put throws inside `applyPull`, and `applyPull` is
     * one transaction — so it rolls back the whole pull, not the leads: the
     * customers, the products, the price list, the journey, the configuration,
     * all of it.
     */

    /* §18–§22 — what the ledger says, counted by the office over the whole
       account rather than derived here from the orders this phone happens to
       hold. A handset that counted its own outbox would tell a salesman a rung
       was open and watch the save refuse it. */
    `ALTER TABLE leads ADD COLUMN countingOrderCount INTEGER;`,
    `ALTER TABLE leads ADD COLUMN deliveredOrderCount INTEGER;`,
    `ALTER TABLE leads ADD COLUMN confirmedPaymentCount INTEGER;`,

    /* §23 — HOW MANY distributors invoice this shop, which is the question the
       gate asks. `distributorCustomerId` beside it has been a column since the
       funnel landed and was filled by nothing, so the count was derived from an
       id that reached no handset and a third-party lead the office had already
       given a distributor was refused its sample. */
    `ALTER TABLE leads ADD COLUMN distributorCount INTEGER;`,

    /* §12 — the two approval steps, the terms and the signed agreement. None of
       the four is this phone's to assert and nothing here writes one; they come
       down so the salesman is told which of them he is waiting on rather than
       being shown a disabled button over a list he cannot act on. */
    `ALTER TABLE leads ADD COLUMN managementReviewApproved INTEGER;`,
    `ALTER TABLE leads ADD COLUMN distributorApprovalApproved INTEGER;`,
    `ALTER TABLE leads ADD COLUMN commercialTermsAgreed INTEGER;`,
    `ALTER TABLE leads ADD COLUMN agreementOnFile INTEGER;`,

    /*
     * §5.3 — WHEN somebody last said the four conversion figures still hold,
     * and deliberately not WHETHER they are stale.
     *
     * The threshold is `leads.figuresFreshDays`, which already rides down with
     * the rest of the `leads.*` keys, so the phone answers the question itself
     * against its own clock. A boolean computed in the office would be a
     * verdict about the moment of the pull — right for a phone syncing through
     * the day and a week out of date on one that has been in a district with no
     * signal, which is exactly the handset this rule is about.
     */
    `ALTER TABLE leads ADD COLUMN figuresConfirmedAt INTEGER;`,

    /* §5.3 — the sales manager's verdict on the checklist. Only `incomplete`
       and `clarification` hold the lead; null is a checklist nobody has been
       asked to review and passes, which is what let the rule ship without
       stopping the whole book on the day it landed. */
    `ALTER TABLE leads ADD COLUMN qualificationReview TEXT;`,

    /* §4.2 — who PLACES the order, where that is not who approves it. The
       eighth qualification condition is satisfied by this OR by a confirmed
       decision maker, so a shop where one man does both is never asked twice. */
    `ALTER TABLE leads ADD COLUMN buyer TEXT;`,

    /* The office's own marks, which the phone has never been given: what a lead
       is worth ranking against, the day a parked one comes back, the coded
       reason it was parked — `holdReason` beside it is the sentence and this is
       the code, and only a code can be counted — and where it came from in more
       words than "manual". */
    `ALTER TABLE leads ADD COLUMN priority TEXT;`,
    `ALTER TABLE leads ADD COLUMN holdResumeDate TEXT;`,
    `ALTER TABLE leads ADD COLUMN holdReasonCode TEXT;`,
    `ALTER TABLE leads ADD COLUMN sourceDetail TEXT;`,

    /*
     * §7 — the three facts the ROLE INSTRUCTION forks on.
     *
     * `roleAction` is what turns a rung noun into the verb somebody is supposed
     * to act on, and the sales manager's line in Negotiation forks on a
     * commitment with no order behind it. A commitment is a day AND a size —
     * `lib/lead-commitment.ts` on the server is the one place that rule lives,
     * and the answer comes down rather than the columns, so this phone cannot
     * hold a second opinion about it.
     *
     * `backOfficeAmId` is a SEAT and not a role: MahekOne has three levels and
     * per-app grants and deliberately no `back_office` role, so the vantage is
     * resolved by comparing this id with the signed-in user, exactly as the
     * lead manager beside it already is.
     */
    `ALTER TABLE leads ADD COLUMN hasCommitment INTEGER;`,
    `ALTER TABLE leads ADD COLUMN hasOrder INTEGER;`,
    `ALTER TABLE leads ADD COLUMN backOfficeAmId TEXT;`,

    /*
     * §16 — HOW MANY TIMES THE OFFICE HAS ASKED, and the day it last asked.
     *
     * `mbos_samples.review_chase_count` has been raised by the hourly pass
     * since the lifecycle shipped, and it never crossed the wire — so the one
     * number that tells a salesman to stop waiting and ring the shop himself
     * existed on the server and nowhere he could read it.
     *
     * NULLABLE, WITH NO DEFAULT, deliberately. `DEFAULT 0` would backfill
     * every row already on this phone with the one value that means "nobody
     * has asked" — which is precisely the fact the screen must not assert on
     * a sample the office has chased three times and has not yet told this
     * handset about. Null says the honest thing: nothing has told us. That is
     * the state `chaseCountOf` answers for, and it is why it answers null
     * rather than zero.
     */
    `ALTER TABLE samples ADD COLUMN reviewChaseCount INTEGER;`,
    `ALTER TABLE samples ADD COLUMN lastReviewChaseAt INTEGER;`,
  ],

  /* ----------------------------------------------------------------------
   * §5.5 — THE COMMITMENT'S OTHER TWO THIRDS, AND TWO FACTS A LEAD ARRIVED
   * WITHOUT.
   * -------------------------------------------------------------------- */
  [
    /*
     * §5.5 — HOW MUCH, and WHAT IS IN THE WAY.
     *
     * Mahek's answer is that a commitment is a date AND a quantity, with the
     * blocker recorded beside it. `expectedOrderDate` and
     * `expectedOrderValuePaise` have had columns since the funnel shipped and
     * these two had none — so `recordExpectedOrder` kept them in `kv` under
     * `lead.commitment.<id>`, where no sync could reach them and no screen but
     * the record page could read them. Both ends landed together: the server
     * column, the wire, this table and the schema that accepts them coming
     * back up.
     *
     * The blocker is a CODE from `leads.orderBlockers` and never a label. Null
     * is not `no_blocker`: that code is somebody being asked and saying
     * nothing is stopping the order, and null is nobody having been asked.
     */
    `ALTER TABLE leads ADD COLUMN expectedOrderQuantityCans INTEGER;`,
    `ALTER TABLE leads ADD COLUMN expectedOrderBlockerCode TEXT;`,

    /*
     * WHEN THE LEAD WAS ACTUALLY RAISED, which this table could not say and
     * looked as though it could.
     *
     * `upsertLeads` binds `now` into `clientCreatedAt` and `serverCreatedAt`,
     * and both mean exactly what they say for a lead the salesman raised on
     * this phone — the moment he typed it in, and the moment the office
     * accepted it. For a lead the OFFICE raised they mean the moment this
     * handset first pulled the row, which is a different fact wearing a name
     * that reads like the right one. An age computed off it says "today" on a
     * four-year-old lead, and says something else again after a reinstall.
     *
     * So it is a COLUMN OF ITS OWN rather than a better binding for
     * `clientCreatedAt`: that one is what the outbox reasons about, it is
     * honest for every lead authored here, and one column cannot carry two
     * facts. Epoch milliseconds, like every other instant in this database.
     *
     * It is why the book draws "N days on this rung" off `stageSince` and has
     * no counterpart to the web's age buckets — there was nothing to compute
     * one from that would not have been a lie.
     */
    `ALTER TABLE leads ADD COLUMN createdAt INTEGER;`,

    /*
     * WHO HOLDS THE BACK OFFICE SEAT, in words.
     *
     * `backOfficeAmId` arrived with §7 and an id is not a person: this app
     * holds no user table, so a screen could say the seat was filled and never
     * who filled it. `leadManagerName` has ridden down beside its own id since
     * the funnel shipped for exactly this reason, and §7 gives the back office
     * real work at several rungs — "somebody at the office is holding this" is
     * a worse sentence than a name, when the name exists.
     */
    `ALTER TABLE leads ADD COLUMN backOfficeAmName TEXT;`,
  ],

  /* ---- the office's own reading of the shop, arriving --------------------
   *
   * Three channels that went UP and never came back, and each of them breaks
   * something on the record this phone draws.
   */
  [
    /*
     * WHO MADE THE CALL, in words.
     *
     * `lead_validations` has carried `calledAt` and a verdict since §E shipped
     * and no name for the person behind either, because every row in it was
     * written on THIS phone by the man holding it — asking who made it was
     * asking who he was. The office's own calls change that: "the office rang
     * them" is a sentence about somebody, and a card that cannot say who is one
     * a salesman cannot act on, because the answer to a figure he disagrees
     * with is to ring that person back.
     *
     * Resolved by the office rather than looked up here, for the reason
     * `leadManagerName` already rides beside its id: this app holds no user
     * table.
     */
    `ALTER TABLE lead_validations ADD COLUMN calledByName TEXT;`,

    /*
     * §5.2 — WHO CHANGED WHAT ON THIS LEAD, AND WHY.
     *
     * The corrected VALUES have always reached the phone, on the lead itself.
     * The record of the correction never has — so a salesman opened a shop he
     * had answered for last week and found his figure quietly replaced, with
     * nothing anywhere saying who replaced it or on what grounds. That is the
     * SILENT OVERWRITE the whole verification mechanism exists to prevent,
     * kept honestly on the web and broken here.
     *
     * REFERENCE and not owned: nothing on this phone writes this table. A
     * salesman's own Confirm/Correct/Unable-to-verify answers wait in `kv`
     * until a lead save carries them up as `fieldChecks`, and they come back
     * here as rows once the office has them. So a plain upsert is right, with
     * no `syncState` guard to keep — there is no local answer for a pull to
     * write over.
     *
     * All three verdicts, because they are three different facts. A
     * confirmation is evidence somebody asked again and got the same answer;
     * `unverified` is we asked and could not establish it. Folding either into
     * the other is how a figure nobody could check comes to look checked.
     *
     * `validationId` is NULLABLE and the null is the answer to WHICH DOOR: a
     * check made on the office's call names one, a check made standing in the
     * shop names none. A second column saying the same thing is a column that
     * can contradict this one.
     *
     * `changedAt` is epoch milliseconds like every other instant here.
     */
    `CREATE TABLE IF NOT EXISTS lead_field_checks (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      validationId TEXT,
      field TEXT NOT NULL,
      verdict TEXT NOT NULL,
      original TEXT,
      corrected TEXT,
      reason TEXT,
      changedById TEXT,
      changedByName TEXT,
      changedAt INTEGER NOT NULL
    );`,
    /* The record draws these one field at a time, newest first, for one lead.
       That is the only question asked of this table and it is the index. */
    `CREATE INDEX IF NOT EXISTS idx_lead_checks_cust ON lead_field_checks(customerId, changedAt DESC);`,
  ],

  /* ---- §8's other twelve answers, which had nowhere to land here ---------
   *
   * `mbos_lead_validations` has a column for each of §8's seventeen questions;
   * this table had five of them, the wire declared the same five, and
   * `app/validate.tsx` filtered its own form down to match. So the one call
   * that authorises a sample could not record whether the SHOP said it was
   * ready for a trial — §5.4 turns on that answer — and a call made from a car
   * recorded a third of the conversation a call made at a desk did, into one
   * table, with nothing on either row saying which it was.
   *
   * TEXT and not INTEGER, exactly as the office's own columns are: "he came but
   * only for five minutes" and "ready once the season turns" are the answers
   * worth having and a tick cannot hold either. NULL stays "nobody asked" and a
   * filled box stays "asked, including where the answer was no" — no default
   * turns one into the other at either end.
   *
   * Adding the block IS adding the migration: `SCHEMA_VERSION` counts them.
   */
  [
    `ALTER TABLE lead_validations ADD COLUMN salesmanVisited TEXT;`,
    `ALTER TABLE lead_validations ADD COLUMN mahekExplained TEXT;`,
    `ALTER TABLE lead_validations ADD COLUMN productUnderstood TEXT;`,
    `ALTER TABLE lead_validations ADD COLUMN currentProduct TEXT;`,
    `ALTER TABLE lead_validations ADD COLUMN growthPotential TEXT;`,
    `ALTER TABLE lead_validations ADD COLUMN priceConcern TEXT;`,
    `ALTER TABLE lead_validations ADD COLUMN genuineInterest TEXT;`,
    `ALTER TABLE lead_validations ADD COLUMN creditConcern TEXT;`,
    `ALTER TABLE lead_validations ADD COLUMN competitorConcern TEXT;`,
    `ALTER TABLE lead_validations ADD COLUMN readyForTrial TEXT;`,
    `ALTER TABLE lead_validations ADD COLUMN readyForCommercial TEXT;`,
    `ALTER TABLE lead_validations ADD COLUMN readyForOrder TEXT;`,
  ],

  /*
   * THE SKU CODE, which is what a salesman and a shopkeeper both call a
   * product by. `products.external_code` at the office — the legacy Product ID
   * every active SKU carries — and the one thing that tells "Mahek Enamel
   * Thinner 800Ml (Loose)" from its 44-can box at a glance. The order form
   * prints it on every row and searches it.
   */
  [`ALTER TABLE products ADD COLUMN sku TEXT;`],

  /*
   * A CHANGE TO AN APPROVED ORDER, asked for rather than made. Until accounts
   * decide an order he edits it directly; after that the change goes to them
   * as a request, and this row is how he follows it — sent, then accepted or
   * declined with the reason. Office-written fields arrive on `orderChanges`.
   */
  [
    `CREATE TABLE IF NOT EXISTS order_change_requests (
      id TEXT PRIMARY KEY,
      orderId TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      note TEXT,
      decisionNote TEXT,
      totalAmountPaise INTEGER,
      linesJson TEXT,
      requestedAt INTEGER,
      decidedAt INTEGER,
      clientCreatedAt INTEGER,
      serverCreatedAt INTEGER,
      deviceId TEXT,
      syncState TEXT NOT NULL DEFAULT 'queued',
      syncMessage TEXT
    );`,
    `CREATE INDEX IF NOT EXISTS idx_order_change_requests_order ON order_change_requests(orderId);`,
  ],

  /*
   * WHAT HE SAID ABOUT WHERE HE WORKS. The office allocates his cities and
   * areas; from the Journeys screen he accepts them or asks for different
   * ones. `signature` is the allocation he was looking at (see
   * `lib/territory-signature.ts`), so an acceptance stops counting the moment
   * the office changes his areas. A change request's verdict arrives on the
   * approvals channel and on `territoryRequests`.
   */
  [
    `CREATE TABLE IF NOT EXISTS territory_requests (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      currentPlaces TEXT NOT NULL DEFAULT '[]',
      requestedPlaces TEXT NOT NULL DEFAULT '[]',
      reason TEXT,
      signature TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'pending',
      decisionNote TEXT,
      decidedAt INTEGER,
      clientCreatedAt INTEGER NOT NULL,
      serverCreatedAt INTEGER,
      deviceId TEXT NOT NULL,
      syncState TEXT NOT NULL DEFAULT 'local',
      syncMessage TEXT
    );`,
  ],

  /*
   * HIS CUSTOMERS' OWN MONTHLY TARGETS, this month and last.
   *
   * The person target on Performance says how far he is from his month; this
   * says which of his shops the rest would come from. Pure reference, like
   * `performance`: nothing on the phone sets a target or adds to what a shop
   * achieved. `key` is `period|customerId`, stamped on arrival, because a
   * shop carries one row per month. `pendingPaise` is what is still waiting
   * for accounts and is never part of `achievedPaise`.
   */
  [
    `CREATE TABLE IF NOT EXISTS customer_targets (
      key TEXT PRIMARY KEY,
      period TEXT NOT NULL,
      customerId TEXT NOT NULL,
      targetPaise INTEGER NOT NULL DEFAULT 0,
      achievedPaise INTEGER NOT NULL DEFAULT 0,
      pendingPaise INTEGER NOT NULL DEFAULT 0,
      isDefault INTEGER NOT NULL DEFAULT 1,
      carriedForward INTEGER NOT NULL DEFAULT 0,
      computedAt TEXT,
      lastSyncedAt INTEGER NOT NULL DEFAULT 0
    );`,
    `CREATE INDEX IF NOT EXISTS idx_customer_targets_period ON customer_targets(period);`,
  ],

  /*
   * THE BOOK'S TWO LISTS, at ten thousand shops.
   *
   * `idx_customers_name` sorts by `name` under BINARY, and the Customers tab
   * orders by `name COLLATE NOCASE, id` — a different collation, so SQLite
   * could not walk that index and sorted the whole table on every page. With
   * this one an A–Z page walks the index in order and stops after the page it
   * was asked for.
   *
   * `idx_leads_book` serves the lead book's own narrowing, which always opens
   * on `archived` and most often on a rung.
   */
  [
    `CREATE INDEX IF NOT EXISTS idx_customers_name_nocase ON customers(name COLLATE NOCASE, id);`,
    `CREATE INDEX IF NOT EXISTS idx_leads_book ON leads(archived, funnelStage);`,
  ],

  /*
   * A SHOP'S TARGET CAN BE A NUMBER OF BILLS as well as rupees. Null is "no
   * count asked", never zero — a zero would read as met on a shop nobody set
   * one for. The table is replaced wholesale on every pull, so an older
   * phone simply starts receiving the two columns the pull after it updates.
   */
  [
    `ALTER TABLE customer_targets ADD COLUMN billTarget INTEGER;`,
    `ALTER TABLE customer_targets ADD COLUMN billsAchieved INTEGER NOT NULL DEFAULT 0;`,
  ],

  /*
   * A TASK CAN ASK FOR SOMETHING. The office's assignment carries a form —
   * text, numbers, picks, photos, a birthday — and the answers go back on the
   * task. `form` is the office's, rewritten on every pull; `responses` is his,
   * held under the same `noPending` guard every owned row is. JSON text, as
   * `snoozeHistory` beside them already is.
   */
  [
    `ALTER TABLE tasks ADD COLUMN campaignId TEXT;`,
    `ALTER TABLE tasks ADD COLUMN form TEXT;`,
    `ALTER TABLE tasks ADD COLUMN responses TEXT;`,
    /* What the customer record says about this task's shop, for questions
       linked to it: shown on each question and used as its first answer. */
    `ALTER TABLE tasks ADD COLUMN context TEXT;`,
  ],

  /*
   * AN EXPENSE IS LOGGED, NOT SENT, and an allowance is the office's.
   *
   * There is no closing a day any more: every expense he logs goes straight
   * to his manager, and the meal and kilometre allowances are worked out at
   * the office from his punches and trips. Those allowance lines come DOWN on
   * the `expenseBook` channel into this same table, flagged by `allowance`,
   * so the screen can list them apart from what he logged and never offer to
   * "fix and resend" something he never sent. `decisionNote` is what his
   * manager said on any decision — a part approval carries a reason as much as
   * a refusal does, and `rejectionReason` only ever held one of them.
   */
  [
    `ALTER TABLE expenses ADD COLUMN allowance INTEGER NOT NULL DEFAULT 0;`,
    `ALTER TABLE expenses ADD COLUMN decisionNote TEXT;`,
  ],

  /*
   * A LIBRARY OF HUNDREDS IS SEARCHED, NOT SCROLLED.
   *
   * `description` is what the office wrote about a document, and the search
   * reads it; `publishedAt` is when it went out, which is what "New" means.
   * `kind` has been a column since v1 and was never filled — the pull now sends
   * the file's media type in it, which is what tells the viewer to draw pages.
   */
  [
    `ALTER TABLE documents ADD COLUMN description TEXT;`,
    `ALTER TABLE documents ADD COLUMN publishedAt INTEGER;`,
  ],

  /*
   * SAMPLE / TRIAL, STEP 1 — WHEN IT IS PLANNED TO GO, AND HOW.
   *
   * `plannedSendDate` is a day (`YYYY-MM-DD`) and `sendingMode` is `courier` or
   * `hand_delivery`. Neither says the sample has been sent; they are the answers
   * to the request form's third and fourth questions. NULL on every sample raised
   * before they were asked, and nothing fills them in.
   */
  [
    `ALTER TABLE samples ADD COLUMN plannedSendDate TEXT;`,
    `ALTER TABLE samples ADD COLUMN sendingMode TEXT;`,
  ],

  /*
   * WHETHER A TARGET WAS SET, said by the office rather than guessed here.
   *
   * The phone read it off the figures — any component above zero — and the
   * figures cannot answer it: the office writes a score row for anybody who
   * sold something and stores an unasked component as zero. `hasTarget` is
   * `target_id is not null` on that row. NULLABLE, because a row pulled before
   * the office sent it has no answer, and the screen falls back to the old
   * reading for exactly those.
   */
  [`ALTER TABLE performance ADD COLUMN hasTarget INTEGER;`],

  /*
   * A TARGET NAMES ITS SHOP, because the shop may not be on this phone. The
   * office credits him with shops outside the area he is allocated, and the
   * book is narrowed to that area — so those targets arrived with no customer
   * row to read a name off. Read only where the customer row is missing.
   */
  [
    `ALTER TABLE customer_targets ADD COLUMN customerName TEXT;`,
    `ALTER TABLE customer_targets ADD COLUMN customerCity TEXT;`,
  ],

  /*
   * THE ORDER HUB'S WORDS, sent on `myOrders`. An order is a TO number until
   * the back office and the Production Head have checked it; then it has its
   * order number, goes to accounts and the Production Head's MRP check, and on
   * to the lorry. The office works out where it is (`lib/order-journey.ts`)
   * and the phone draws it: `journeySteps` is that ladder as JSON, and
   * `journeyEditable` is whether it is still a TO he may change. NULL on every
   * order the office has not described yet, which the screen reads the old way.
   */
  [
    `ALTER TABLE orders ADD COLUMN toNo INTEGER;`,
    `ALTER TABLE orders ADD COLUMN erpOrderNo INTEGER;`,
    `ALTER TABLE orders ADD COLUMN journeyStatus TEXT;`,
    `ALTER TABLE orders ADD COLUMN journeyTone TEXT;`,
    `ALTER TABLE orders ADD COLUMN journeyBanner TEXT;`,
    `ALTER TABLE orders ADD COLUMN journeyEditable INTEGER;`,
    `ALTER TABLE orders ADD COLUMN journeySteps TEXT;`,
  ],

  /*
   * THE ORDER HUB, OPTION A: Accounts approve a TO, send it back or decline
   * it, and an order sent with no signal may be marked a POSSIBLE DUPLICATE of
   * another TO. `journeyState` is where it is as a code (`lib/order-journey.ts`'s
   * `JourneyState`), `journeyReason` is Accounts' words, `duplicateOfToNo` the
   * TO it may be. NULL until the office describes the order.
   */
  [
    `ALTER TABLE orders ADD COLUMN journeyState TEXT;`,
    `ALTER TABLE orders ADD COLUMN journeyReason TEXT;`,
    `ALTER TABLE orders ADD COLUMN duplicateOfToNo INTEGER;`,
  ],

  /*
   * A SHOP HE ADDED, AND WHAT THE OFFICE SAID ABOUT IT.
   *
   * `customers` is reference data, so it had no sync state — and a shop he
   * opened at a counter is the one customers row he AUTHORS. The office
   * refusing it (a duplicate number, no distributor) reached the outbox and
   * nothing else: the card looked like every other shop for ever and took
   * orders that could only be blocked. `syncState` and `syncMessage` are the
   * pair every owned table carries; 'synced' by default, because every row
   * already here came from the office. `serverCreatedAt` is the third column
   * `setEntityState` writes on an accept — without it the accept would throw
   * inside the push loop (`mbos-wire.test.ts` says how that went last time).
   *
   * `address` is the office's written address, which a lead carried down its
   * own channel and lost the day it converted. `serverUpdatedAt` is the
   * office's clock on the row (epoch ms), sent back as `baseUpdatedAt` on a
   * shop edit so a desk's newer change is seen as a conflict.
   */
  [
    `ALTER TABLE customers ADD COLUMN syncState TEXT NOT NULL DEFAULT 'synced';`,
    `ALTER TABLE customers ADD COLUMN syncMessage TEXT;`,
    `ALTER TABLE customers ADD COLUMN serverCreatedAt INTEGER;`,
    `ALTER TABLE customers ADD COLUMN address TEXT;`,
    `ALTER TABLE customers ADD COLUMN serverUpdatedAt INTEGER;`,
  ],

  /*
   * MONEY, AS THE OFFICE HOLDS IT (Nov 2026).
   *
   * `customer_price_keys` and `price_unoffered` are the two halves of a shop's
   * rate the tag table could not say: shops on one tag but different office
   * price lists, and the products a list prints a dash for. Both REFERENCE,
   * replaced whole on every pull (`sync/money-channels.ts`).
   *
   * `payments.office*` is Accounts' word on a receipt he took — reported,
   * held, confirmed, rejected or reversed — and why, from `myPayments`. NULL
   * until the office has said, which Collections reads as "sent".
   */
  [
    `CREATE TABLE IF NOT EXISTS customer_price_keys (
      customerId TEXT PRIMARY KEY,
      priceKey TEXT NOT NULL
    );`,
    `CREATE TABLE IF NOT EXISTS price_unoffered (
      priceKey TEXT NOT NULL,
      productId TEXT NOT NULL,
      PRIMARY KEY (priceKey, productId)
    );`,
    `ALTER TABLE payments ADD COLUMN officeStatus TEXT;`,
    `ALTER TABLE payments ADD COLUMN officeReason TEXT;`,
    `ALTER TABLE payments ADD COLUMN officeDecidedAt INTEGER;`,
    /* The local running figure was wrong in one direction only — it grew with
       every order and shrank with nothing — so it is let go here; the office's
       figure lands on the first pull (`openOrdered`). */
    `UPDATE customers SET submittedNotInvoicedPaise = 0;`,
    /* What was paid back to him that month, off the payouts ledger. */
    `ALTER TABLE salary ADD COLUMN paidBackPaise INTEGER;`,
  ],

  /*
   * FAKE GPS AND MOVEMENT ON EACH READING. Android marks a reading that came
   * from a fake-location app (`mocked`), and Activity Recognition says what
   * he was doing when it was taken. Both go up beside the reading — never in
   * its id, which is its own `at|lat|lng`. 1/0/NULL: NULL is a reading taken
   * before the phone could say. docs/agents/home-time-and-field-integrity.md.
   */
  [
    `ALTER TABLE positions ADD COLUMN mocked INTEGER;`,
    `ALTER TABLE positions ADD COLUMN activity TEXT;`,
  ],

  /*
   * HOW FAST HE WAS GOING WHEN EACH READING WAS TAKEN, in metres a second —
   * the provider's own figure, NULL where it had none. It rides beside the
   * reading like accuracy does and never in its id. The office uses it for a
   * trip's top speed and for the stretches over the speeding limit, where
   * working speed out from two fixes would turn GPS jitter into 90 km/h.
   */
  [
    `ALTER TABLE positions ADD COLUMN speedMps REAL;`,
  ],

  /*
   * OUTSTATION MODE (Dec 2026). An approved tour is no longer a request on a
   * list: on its dates the day may stay open to `tourMaxDayHours`, the base
   * sheet is not asked and the punch-out asks how the day ends.
   *
   * `tours.nights` is `[{ date, city }]` — where he sleeps the night of each
   * date — and `travelMode` the trip's mode key. `endedOn` is the office's
   * copy of "back home early"; `advancePaise` the advance APPROVED (the
   * approval's amount), as against `estimatedCostPaise`, the advance ASKED.
   *
   * `attendance_days.dayEnd` is how a tour day ended (`night_halt`,
   * `overnight`, `home`), with the town he stayed in and the tour it belongs
   * to — read back by Home for "Last night" and the closed day's strip.
   * docs/agents/mbos-travel-punch-and-visits.md, "Outstation tours on the handset".
   */
  [
    `ALTER TABLE tours ADD COLUMN nights TEXT NOT NULL DEFAULT '[]';`,
    `ALTER TABLE tours ADD COLUMN travelMode TEXT;`,
    `ALTER TABLE tours ADD COLUMN endedOn TEXT;`,
    `ALTER TABLE tours ADD COLUMN advancePaise INTEGER;`,
    `ALTER TABLE attendance_days ADD COLUMN dayEnd TEXT;`,
    `ALTER TABLE attendance_days ADD COLUMN nightHaltCity TEXT;`,
    `ALTER TABLE attendance_days ADD COLUMN tourId TEXT;`,
  ],
  /* Submit for Verification: a shop Prospect held with its owner, when it was
     last sent to the manager, and when the manager sent it back. */
  [
    `ALTER TABLE leads ADD COLUMN submitHeld INTEGER NOT NULL DEFAULT 0;`,
    `ALTER TABLE leads ADD COLUMN submittedAt INTEGER;`,
    `ALTER TABLE leads ADD COLUMN returnedAt INTEGER;`,
  ],

  /* Whether the office says this person may verify the lead. Null is "the
     office has not said", and the phone falls back to the person's level. */
  [`ALTER TABLE leads ADD COLUMN canVerify INTEGER;`],

  /* The relationship stage (New / Regular Customer), derived by the server from
     the customer's invoiced orders and sent beside `healthBand`. Optional: null
     is no invoiced order yet, a lead, or a third-party shop. */
  [`ALTER TABLE customers ADD COLUMN relationshipStage TEXT;`],

  /* Buying predictability (Predictable / Variable / Unpredictable), derived by
     the server from invoiced orders and sent beside the cycle. Optional: null
     is not enough history, a lead, or a third-party shop. */
  [
    `ALTER TABLE customers ADD COLUMN cyclePredictability TEXT;`,
    `ALTER TABLE customers ADD COLUMN cycleVariationPct INTEGER;`,
  ],

  /* The server's own status word (Active / At Risk / Inactive / Lost /
     Deactivated / Dead) and reorder date + state ('due' | 'overdue'), made by
     the one resolver the web reads. Optional: null means the server has not
     said (an older server, or not computed yet), and the phone then keeps its
     own band and reorder arithmetic. */
  [
    `ALTER TABLE customers ADD COLUMN statusWord TEXT;`,
    `ALTER TABLE customers ADD COLUMN reorderDueOn TEXT;`,
    `ALTER TABLE customers ADD COLUMN reorderState TEXT;`,
  ],

  /* To-dos. `todos` is what he writes for himself and nobody else sees;
     `tasks.completedAt` is when a task was closed on this phone, for the
     "Done today" list. It is local and never sent. */
  [
    `ALTER TABLE tasks ADD COLUMN completedAt INTEGER;`,
    `CREATE TABLE IF NOT EXISTS todos (
       id TEXT PRIMARY KEY,
       title TEXT NOT NULL,
       dueDate TEXT,
       status TEXT NOT NULL DEFAULT 'open',
       completedAt INTEGER,
       clientCreatedAt INTEGER NOT NULL,
       serverCreatedAt INTEGER,
       deviceId TEXT NOT NULL,
       syncState TEXT NOT NULL DEFAULT 'queued',
       syncMessage TEXT
     );`,
  ],

  /* Start tour / End tour, and the hotel said at a night halt. */
  [
    `ALTER TABLE tours ADD COLUMN startedAt INTEGER;`,
    `ALTER TABLE tours ADD COLUMN endedAt INTEGER;`,
    `ALTER TABLE attendance_days ADD COLUMN nightHaltHotel TEXT;`,
  ],
];

/**
 * DERIVED, never typed.
 *
 * It was a literal, and it drifted: the travel and expense module added an
 * eleventh block and left the constant at 10, so `migrate()`'s own
 * `current >= SCHEMA_VERSION` guard returned before running it. A FRESH install
 * was fine — it starts at 0 and runs everything — which is exactly why nobody
 * saw it. Every handset that already had the app sat at `user_version = 10`,
 * skipped the block, and had no travel tables at all.
 *
 * A version that counts the migrations cannot disagree with them. Adding a
 * block is now the whole of adding a migration.
 */
export const SCHEMA_VERSION = MIGRATIONS.length;


/** Tables holding work the salesman authored. A sync never deletes from these. */
export const OWNED_TABLES = [
  'visits', 'orders', 'order_lines', 'payments', 'attendance_days', 'tasks',
  'leads', 'samples', 'complaints', 'expenses', 'leave_requests', 'tours',
  'competitor_records', 'approvals', 'order_change_requests', 'territory_requests',
  /* The funnel's two. A lead's timeline is written here as it happens and the
     office keeps its own — a sync never deletes a line of it, because what a
     salesman recorded about a shop is the record even where the office's own
     copy disagrees about a stage. */
  'lead_events', 'sample_feedback',
  /* The validation call is his work when he makes it and the office's when
     they do, and both land here under one id — so it is owned in the same
     sense `leads` is, and a pull writes it only under `syncState = 'synced'`. */
  'lead_validations',
  /* His own reminders. */
  'todos',
  /* The day and its legs are his work, not the office's — a pull must never
     delete a leg he recorded in a market and has not sent yet. */
  'expense_days', 'travel_legs',
] as const;

/** Tables replaced wholesale by a pull. Safe to clear on sign-out. */
export const REFERENCE_TABLES = [
  'customers', 'products', 'price_list', 'schemes', 'timeline_events',
  'journey_stops', 'leave_balances', 'holidays', 'documents', 'courses',
  'notifications', 'performance', 'salary', 'customer_targets',
  'customer_orders', 'customer_payments', 'customer_bills',
  'customer_price_keys', 'price_unoffered',
  /* The record of who checked a finding and what came of it. Written only by
     the office — a salesman's own checks go up through the lead save and come
     back here — so there is never a local answer for a pull to lose. */
  'lead_field_checks',
  /* The policy and the modes are the office's, wholly. `expense_exceptions`
     is too: they are the office's questions about his day, and a question he
     has already answered comes back answered rather than being kept here. */
  'travel_modes', 'expense_policy', 'expense_exceptions',
  /*
   * `journey_days` is here, and it is the awkward one.
   *
   * The office owns the day and the salesman owns his answer to it, so it is
   * neither purely reference nor purely owned. It is cleared on sign-out
   * because the answer is on the SERVER the moment it syncs — a refusal that
   * has not synced is in the outbox, which survives, and one that has is
   * already the office's record.
   */
  'journey_days',
] as const;
