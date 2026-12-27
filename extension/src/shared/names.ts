// Column and table names in SQL we write, quoted only when DuckDB needs it.

/** Words DuckDB won't take as a bare column name */
export const RESERVED: ReadonlySet<string> = new Set(('ALL ANALYSE ANALYZE AND ANTI ANY ARRAY AS ASC ASOF ASYMMETRIC AT AUTHORIZATION BINARY BOTH BY CASE CAST CHECK ' +
    'COLLATE COLLATION COLUMN CONCURRENTLY CONSTRAINT CREATE CROSS DEFAULT DEFERRABLE DESC DESCRIBE DISTINCT DO ELSE END EXCEPT FALSE ' +
    'FETCH FOR FOREIGN FREEZE FROM FULL GLOB GRANT GROUP HAVING ILIKE IN INITIALLY INNER INTERSECT INTO IS ISNULL JOIN LAMBDA LATERAL ' +
    'LEADING LEFT LIKE LIMIT NATURAL NOT NOTNULL NULL OFFSET ON ONLY OR ORDER OUTER OVERLAPS PIVOT PIVOT_LONGER PIVOT_WIDER PLACING ' +
    'POSITIONAL PRIMARY QUALIFY REFERENCES RETURNING RIGHT SELECT SEMI SHOW SIMILAR SOME SUMMARIZE SYMMETRIC TABLE TABLESAMPLE THEN TO ' +
    'TRAILING TRUE UNION UNIQUE UNPACK UNPIVOT USING VARIADIC VERBOSE WHEN WHERE WINDOW WITH').split(' '));

export function ident(name: string): string {
    return /^[a-z_][a-z0-9_]*$/.test(name) && !RESERVED.has(name.toUpperCase()) ? name : `"${name.replace(/"/g, '""')}"`;
}

/** Schemas and table of a DuckDB table as the engine labels it: `orders`, `sales.targets`, `finance."2024.q1"` */
export function tablePath(label: string): string[] {
    const parts = label.match(/"(?:[^"]|"")*"|[^."]+/g) ?? [];
    return parts.map(p => p.startsWith('"') ? p.slice(1, -1).replace(/""/g, '"') : p);
}
