---
kind: fixed
area: Sheets
picture: sheets-right-numbers.webp
picture-text: A sum of everything that starts with “app”, in a small household table
---
Sheets now calculates the way Excel does. An empty cell counts as 0 or as no text, COUNTIF understands "<5" and "App*", a word between the numbers no longer breaks a sum, 1,200, $5, 50% and 2024-06-05 count as numbers and are numbers in the Excel file you save, 0.1+0.2 is 0.3, and a running total can go on for thousands of rows. **Spreadsheets you already have may show other numbers now, and the new ones are the right ones.** Copy, paste and clicks inside a cell stay in its text, and in a sorted or filtered view a formula takes the cells you point at. A sum keeps its rows when you apply a sort order to everyone. If they would end up apart, Wabi asks first and names the cell with the sum. When you cut cells and paste them elsewhere, also on another sheet, the formulas that count with them follow. If they can't, because a sorted view would mix the cells up, Wabi says so and changes nothing. And if a formula shows another number after a move, because a number was pulled out of its sum, Wabi names it. On a phone a tap on a cell puts it into the formula you are writing.

One thing to look at: a formula with ^ after a minus, such as =-A1^2, now gives the same number as in Excel where it came from an Excel file. Copies of it that you filled down in Wabi keep the old way; fill them down once more.
