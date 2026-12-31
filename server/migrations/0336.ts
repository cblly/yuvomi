// Food / household classification of a shopping category (#1756). NULL means
// not classified, which every existing and every new category is. The list is
// shared by Shopping and Stock; a row keeps its kind through a rename, and a
// deleted category takes it along.
export default {
    version: 336,
    description: 'Categories: optional food / household classification (#1756)',
    up: `
      ALTER TABLE shopping_categories ADD COLUMN kind TEXT CHECK(kind IN ('food', 'household'));
    `,
  };
