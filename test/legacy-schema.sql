CREATE TABLE businesses (id serial PRIMARY KEY, slug text UNIQUE, name text, timezone text, locale text);
CREATE TABLE services (id serial PRIMARY KEY, business_id int REFERENCES businesses, name text, description text, price_cents int, duration_minutes int, is_active boolean DEFAULT true);
CREATE TABLE providers (id serial PRIMARY KEY, business_id int REFERENCES businesses, name text, is_active boolean DEFAULT true);
CREATE TABLE provider_services (provider_id int REFERENCES providers, service_id int REFERENCES services, PRIMARY KEY (provider_id, service_id));
CREATE TABLE clients (id serial PRIMARY KEY, business_id int REFERENCES businesses, name text, phone text, notes text);
CREATE TABLE bookings (id serial PRIMARY KEY, business_id int REFERENCES businesses, client_id int REFERENCES clients, provider_id int REFERENCES providers, service text, date text, time text, notes text, status text, updated_at timestamptz DEFAULT now());
