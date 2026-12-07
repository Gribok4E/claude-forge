FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src
FROM mcr.microsoft.com/dotnet/aspnet:10.0
COPY --from=build /app /app
FROM build AS tools
