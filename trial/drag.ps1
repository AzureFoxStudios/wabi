# A small window that holds a file, to be dragged somewhere else.
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$f = New-Object System.Windows.Forms.Form; $f.Text = 'drag me'; $f.StartPosition = 'Manual'; $f.Location = '20,20'; $f.Size = '220,120'; $f.TopMost = $true; $f.BackColor = 'Orange'
$files = [string[]]@($args[0])
$f.Add_MouseDown({ $d = New-Object System.Windows.Forms.DataObject([System.Windows.Forms.DataFormats]::FileDrop, $files); [void]$f.DoDragDrop($d, 'Copy') })
[System.Windows.Forms.Application]::Run($f)
