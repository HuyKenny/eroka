-- Facet landing 'Přirážecí vibrátory' (29. 11. 2026; search "přirážecí vibrátor" 250/month in Ahrefs CZ; ~80 products by name).
-- Members come from the importer rule generated from src/data/fasety.ts (cat_products direct = 2) at the nightly finalize.
INSERT OR IGNORE INTO categories (id, slug, name, parent, description_html, second_html, seo_title) VALUES
(3121, 'prirazeci-vibratory', 'Přirážecí vibrátory', (SELECT id FROM categories WHERE slug = 'vibratory'), '<p>Přirážecí vibrátory na jednom místě – pomůcky, které se pohybují dopředu a dozadu a k vibraci přidávají přirážení: od kompaktních modelů po rabbit vibrátory, realistické tvary a větší přístroje. Ceny porovnáváme u všech ověřených obchodů, se kterými spolupracujeme, a u každého produktu uvidíte, kde je nejlevnější a skladem.</p>', '<h2>Na co se dívat</h2><ul><li>Délka zdvihu a počet rychlostí – začátečníkovi stačí plynulá regulace a nižší výkon.</li><li>Tělu bezpečný silikon se snadno čistí.</li><li>Nabíjení přes USB vyjde levněji než baterie, dálkové ovládání ocení páry.</li><li>Anální modely musí mít rozšířenou základnu.</li></ul><p>Podrobnosti najdete v článku <a href="/prirazeci-vibrator-jak-vybrat/">Přirážecí vibrátor: jak funguje a jak vybrat</a>.</p>', 'Přirážecí vibrátory: srovnání cen %currentyear% | Eroka');
INSERT OR IGNORE INTO slugs (slug, kind, ref_id) VALUES
('prirazeci-vibratory', 'category', 3121);

-- "magic wand" (1 000/month in Ahrefs CZ): the existing wand category title starts with the searched phrase
UPDATE categories SET seo_title = 'Magic wand: masážní hlavice (wand vibrátory) | Eroka' WHERE slug = 'masazni-vibratory' AND seo_title = 'Masážní hlavice (wand vibrátor): srovnání cen | Eroka';
