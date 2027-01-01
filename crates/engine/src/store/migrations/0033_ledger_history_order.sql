-- rbitcoin 0.11.0 lists a block's transactions in their order in the block, where it listed them by
-- txid. The kept histories follow the node's order, and the rows of 0015 cannot be put in it, since
-- they hold no position. So the lists are dropped, and each is asked of the node again once
-- (docs/STORE.md, "ledger").
DROP TABLE ledger_history;
UPDATE ledger_scripts SET history = 0, history_height = NULL, hid = NULL, history_taken = NULL
WHERE history IN (1, 2);

-- One row per confirmed transaction of a script, in the node's order: height, then place.
CREATE TABLE ledger_history (
    hid INTEGER NOT NULL,
    height INTEGER NOT NULL,
    place INTEGER NOT NULL, -- among the script's transactions in the block, from 0
    txid BLOB NOT NULL, -- 32 bytes, internal order
    PRIMARY KEY (hid, height, place)
) STRICT, WITHOUT ROWID;
