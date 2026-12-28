# Change Log

## [0.2.0]

Now runs on DuckDB 2.0.1.

### DuckDB 2.0

- Opens databases written by DuckDB 2.0 as well as 1.x, including tables in nested schemas.
- Shows which format a database has, and saves copies that DuckDB 1.x can open or in the 2.0 format.
- **Update SQL for DuckDB 2.0** rewrites lambdas and `~` patterns in SQL written for 1.x. DuckDB 2.0 reads some SQL differently: `x -> …` lambdas and `//` or `%` by zero are errors, and `~` matches part of the text.
- `VARIANT` columns open and show as JSON.
- Opens and saves GeoJSON, and shows shapes as text.

### Opening files

- Files with stray values, lines that don't fit, or Windows-1252 and UTF-16 text open, with a note about how they were read.
- Excel sheets that mix text and numbers in a column open.
- Columns named after SQL keywords, such as `at`, `left` or `by`, work everywhere.

### Table

- Filters in every column header: ranges on a histogram, values to tick, text to find. Bars of the small charts filter too.
- Select and copy blocks of cells, with their sum and average.
- Double-click a cell to see its whole value, with a tree for nested ones.
- Find, show and hide columns in wide tables.
- Thousands separators and even decimals; copies and exports keep the exact value.
- Works fully from the keyboard.

### SQL

- Coloured SQL, with suggestions for columns, tables, files, values and functions.
- Errors underline the cause and offer the likely fix.
- A history of the queries run on each file.
- Progress for long queries.

### Query builder

- A nearest match join: the closest rows by number, date or text.
- Settings keep their place while you type.

## [0.1.0]

- Opens CSV, TSV, Parquet, JSON, JSON Lines, Excel, SQLite and DuckDB files as a table, with a table or sheet picker for databases and workbooks.
- A SQL bar over every table: the file is `this`, and other files can be queried by path. Sorting, filtering and hiding columns from the table update the SQL.
- Column profiles under each header: a histogram, distinct values and NULLs.
- Charts picked from the columns and grouped by DuckDB; click a bar or point to see its rows.
- A visual query builder for `.qflow.json` files: sources, filters, joins, unions, groups, pivots, windows, formulas, SQL steps, charts and exports, with a preview at every step and Copy as SQL.
- Runs the SQL statement under the cursor in `.sql` files with Ctrl+Enter (Cmd+Enter on macOS).
- A Data Files view in the Explorer listing every data file with its tables and columns.
- Compare a data file with an earlier Git version: rows added, removed and changed.
- Export results as CSV, Parquet, JSON or Excel, or copy them as a Markdown table.
- Handles very large files: tens of millions of rows open in seconds and scroll end to end.
- Works offline with DuckDB 1.5.5 built in, and only reads files in the workspace or ones you open.
