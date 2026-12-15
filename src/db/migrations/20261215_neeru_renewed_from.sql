ALTER TABLE neeru_positions ADD COLUMN IF NOT EXISTS renewed_from_id NUMERIC(78, 0);

UPDATE neeru_positions AS n
   SET renewed_from_id = o.position_id
  FROM neeru_positions AS o
 WHERE n.renewed_from_id IS NULL
   AND o.closed
   AND o.closed_tx_hash = n.deposit_tx_hash
   AND o.user_address = n.user_address
   AND o.position_id <> n.position_id;
