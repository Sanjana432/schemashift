CREATE TABLE IF NOT EXISTS rollout (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  phase text NOT NULL DEFAULT 'source' CHECK (phase IN ('source','dual','target')),
  cursor integer NOT NULL DEFAULT 0,
  ceiling integer NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS legacy_orders (
  order_id integer PRIMARY KEY,
  email text NOT NULL,
  amount_minor integer NOT NULL CHECK (amount_minor BETWEEN 0 AND 100000000),
  status text NOT NULL CHECK (status IN ('open','paid')),
  revision integer NOT NULL CHECK (revision > 0)
);
CREATE TABLE IF NOT EXISTS customers (
  customer_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email text UNIQUE NOT NULL
);
CREATE TABLE IF NOT EXISTS normalized_orders (
  order_id integer PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES customers(customer_id),
  amount_minor integer NOT NULL CHECK (amount_minor BETWEEN 0 AND 100000000),
  status text NOT NULL CHECK (status IN ('open','paid')),
  revision integer NOT NULL CHECK (revision > 0)
);
CREATE TABLE IF NOT EXISTS rollout_events (
  seq integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  action text NOT NULL,
  detail text NOT NULL
);
CREATE OR REPLACE VIEW target_orders AS
  SELECT order_id, email, amount_minor, status, revision
  FROM normalized_orders JOIN customers USING (customer_id);

CREATE OR REPLACE FUNCTION mirror_order(p legacy_orders)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE target_customer integer;
BEGIN
  INSERT INTO customers(email) VALUES (p.email) ON CONFLICT (email) DO NOTHING;
  SELECT customer_id INTO STRICT target_customer FROM customers WHERE email=p.email;
  INSERT INTO normalized_orders VALUES (p.order_id,target_customer,p.amount_minor,p.status,p.revision)
    ON CONFLICT(order_id) DO UPDATE
    SET customer_id=EXCLUDED.customer_id,amount_minor=EXCLUDED.amount_minor,
        status=EXCLUDED.status,revision=EXCLUDED.revision
    WHERE normalized_orders.revision <= EXCLUDED.revision;
END;
$$;

CREATE OR REPLACE FUNCTION dual_write()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT phase FROM rollout WHERE singleton) = 'dual' THEN
    PERFORM mirror_order(NEW);
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER mirror_legacy
  AFTER INSERT OR UPDATE ON legacy_orders FOR EACH ROW EXECUTE FUNCTION dual_write();
