# Query Data Files

Open CSV, Parquet, JSON, Excel, SQLite and DuckDB files as tables in VS Code, and query them with SQL, a visual query builder or charts.

**Works with the latest DuckDB 2.0.** The extension runs on DuckDB 2.0.1 and is ready for the move from 1.x: it opens databases written by either version, saves copies that 1.x can open, and updates SQL written for 1.x.

![Query Data Files in action: filtering a CSV from its column headers, the total of selected cells, a GROUP BY query and its chart](images/demo.gif)

## Features

- **Open any data file as a table.** Parquet, Excel, SQLite and DuckDB files open straight in the table. For CSV, TSV, JSON, JSON Lines and GeoJSON, choose **Open in Query Data Files** from the editor title or the Explorer. Databases list their tables and workbooks their sheets.
- **Damaged files open too.** Stray text in a number column, lines that don't fit, Windows-1252 and UTF-16 text: the file opens, and a note says how it was read and which lines were left out.
- **Filter from the column headers.** Drag a range on a histogram, tick values, search text, or click a bar of a header's small chart. Every click is written into the SQL above the table, so you can keep editing it.
- **Query with SQL.** The open file is `this`, and other files are named by path: `SELECT * FROM this JOIN 'customers.csv' USING (customer_id)`. Columns, files, values and functions are suggested as you type, mistakes are underlined with a button for the likely fix, and **History** keeps your queries.

  ![Writing a query with suggestions, fixing a misspelled column with one click and opening the history](images/sql.gif)

- **Select cells like in a spreadsheet** to copy them and see their sum and average. Double-click a cell to open JSON, lists and long text beside the table.
- **Column profiles** under each header show a histogram, the number of distinct values and the share of NULLs.
- **Charts** picked from your columns, grouped by DuckDB so they stay fast on millions of rows. Click a bar or point to see its rows.

  ![Switching to the chart, splitting it by status and clicking a bar to see its rows](images/charts.gif)

- **Visual query builder.** Build a query as a flowchart of steps (filter, join, nearest match, group, pivot, window, formula and more) with a preview of every step. Flows are saved as `.qflow.json` files and can be copied as SQL at any time.

  ![Building a query flow: joining two files, grouping and charting the result](images/builder.gif)

- **SQL files.** Press **Ctrl+Enter** (**Cmd+Enter** on macOS) to run the statement under the cursor; the results open beside the editor. The **Data Files** view in the Explorer lists every data file with its tables and columns.
- **Compare with Git** to see the rows added, removed and changed since an earlier commit.

  ![Comparing a CSV with its last commit and filtering to the added rows](images/compare.gif)

- **Export** results as CSV, Parquet, JSON, Excel or GeoJSON, or copy them as a Markdown table.
- **Big files:** 45 million rows (3 GB of CSV) open in a few seconds and scroll end to end, and long queries show how far they are.
- Works offline and follows your theme. Queries can only read files in your workspace and files you open, and opening a file never changes it.

## Moving to DuckDB 2.0

DuckDB 2.0 changed its file format and some of its SQL. The extension helps with both:

- **Files.** DuckDB 1.x can't open databases stored in the 2.0 format. The header shows which format a database has, and **Export** saves a copy in the other one.
- **SQL.** Run **Update SQL for DuckDB 2.0** on a `.sql` file to rewrite `x -> x + 1` as `lambda x: x + 1`, and `~` patterns so they still match the whole text.
- Tables in nested schemas and `VARIANT` columns, both supported by DuckDB 2.0, open like any other.

![Saving a DuckDB 2.0 database for DuckDB 1.x, then updating an old SQL file with one click](images/duckdb2.gif)

## Requirements

- VS Code 1.90 or later, on Windows, macOS or Linux (x64 or Arm64).

## Known Issues

- Excel support covers `.xlsx` workbooks, not the older `.xls` format.
- Files with thousands of columns take several seconds to open.
- Files must be on this computer; URLs and cloud storage aren't supported.
- A database that another program has open for writing can't be opened at the same time.
- CSV lines longer than 8 MB can't be read.
- The query builder reads damaged files the way DuckDB does, without the repairs the table makes.
- In an untrusted workspace, data files open but `.sql` files and query flows don't run until you trust it.

Report issues on [GitHub](https://github.com/mashurr/query-data-files/issues).

## Release Notes

See [CHANGELOG.md](CHANGELOG.md).
