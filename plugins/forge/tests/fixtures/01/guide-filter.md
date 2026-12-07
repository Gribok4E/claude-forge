# Build
always 1
<!-- forge:if tier=S -->
only S
<!-- forge:end -->
<!-- forge:if tier=M,L -->
M or L
<!-- forge:end -->
<!-- forge:if tier=M depth=deep -->
M and deep
<!-- forge:end -->
<!-- forge:if depth=deep -->
deep
<!-- forge:end -->
<!-- forge:if repo=new -->
new product
<!-- forge:end -->
<!-- forge:if repo=existing -->
existing repo
<!-- forge:end -->
<!-- forge:if ui=yes -->
with screens
<!-- forge:end -->
always 2
